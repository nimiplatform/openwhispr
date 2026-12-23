const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

// #1685: switching notes or views mid-meeting must not stop the recording or
// lose its transcript. The pipeline lives in the store (#709) and the final
// save runs in the store's stop path (#1494), so whichever view is open when
// the pill's Stop is pressed, the note gets everything that was said.
//
// The shell below mirrors ControlPanel.tsx: MeetingRecordingMount is always
// mounted, and each view renders only while it is the active one. The store,
// Mount and PersonalNotesView are real; NoteEditor is a stub that records its
// mounts, because TipTap needs a real DOM.

const NOTES = {
  11: {
    id: 11,
    title: "Standup",
    content: "",
    transcript: "",
    folder_id: null,
    space_id: 1,
    note_type: "meeting",
  },
  12: {
    id: 12,
    title: "Other note",
    content: "",
    transcript: "",
    folder_id: null,
    space_id: 1,
    note_type: "personal",
  },
};

const MOCKS = {
  "@nimiplatform/app-shell/runtime":
    "export const createNimiLocalAppStandardShellSurface=()=>({}); export const invokeShell=async()=>({allowed:true});",
  "@nimiplatform/sdk":
    "export const createNimiClient=()=>({auth:{status:async()=>({sessionBound:true})},aiConfig:{get:({slotId})=>globalThis.__meetingConfig(slotId)}});",
  "/ui/useToast": `
    const toast = () => "1";
    export const useToast = () => ({ toast, dismiss() {} });
  `,
  "/icons": `export const Plus = () => null; export const Sparkles = () => null;`,
  "./NoteEditor": `
    import { useEffect } from "react";
    export default function NoteEditor(props) {
      globalThis.__editorProps = props;
      useEffect(() => {
        globalThis.__editorLog.push(["mount", props.note.id]);
        return () => globalThis.__editorLog.push(["unmount", props.note.id]);
      }, []);
      return null;
    }`,
  "./SpacesTree": `export default (props) => {
    globalThis.__spacesTreeProps = props;
    return null;
  };`,
  "/overview/ContainerOverview": `export const ContainerOverview = () => null;`,
  "./NotesStructureIntroDialog": `export default () => null;`,
  "./ActionManagerDialog": `export default () => null;`,
  "./AddNotesToFolderDialog": `export default () => null;`,
  "./NotesOnboarding": `export default () => null;`,
  "/hooks/useActionProcessing": `
    export const useActionProcessing = () => ({ state: "idle", actionName: null, runAction() {} });
  `,
  "/stores/actionStore": `export const getActionName = (action) => action.name;`,
  "/hooks/useNotesOnboarding": `
    export const useNotesOnboarding = () => ({ isComplete: true, complete() {} });
  `,
  "/hooks/useTeamSpacesCapability": `export const useTeamSpacesCapability = () => false;`,
  "/useAuth": `export const useAuth = () => ({ isLoaded: true, isSignedIn: false, user: null });`,
  // Just enough of the note store for setActiveNoteId to drive note switches.
  "/stores/deviceNotesStore": `
    export const useDeviceNotesStore = (select) => select({ viewNoteId: null });
  `,
  "/stores/noteStore": `
    import { useSyncExternalStore } from "react";
    const state = { activeNoteId: 11 };
    const subscribers = new Set();
    const subscribe = (fn) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    };
    const notes = () => globalThis.__notes;
    export const setActiveNoteId = (id) => {
      state.activeNoteId = id;
      subscribers.forEach((fn) => fn());
    };
    globalThis.__setActiveNoteId = setActiveNoteId;
    export const useActiveNoteId = () => useSyncExternalStore(subscribe, () => state.activeNoteId);
    export const useActiveNote = () =>
      useSyncExternalStore(subscribe, () => notes()[state.activeNoteId] ?? null);
    export const useNotes = () => [];
    export const useSpaces = () => [];
    export const useFolders = () => [];
    export const useActiveFolderId = () => null;
    export const useActiveContext = () => null;
    export const useIsTreeLoading = () => false;
    export const initializeNotes = async () => {};
    export const initializeNotesTree = async () => {};
    export const loadFolders = async () => {};
    export const setActiveContext = () => {};
    export const revealContainer = () => {};
    export const createFolder = async () => ({ success: false });
    export const getNoteFromStore = (id) => notes()[id] ?? null;
  `,
};

async function setup(t) {
  let root;
  let store;
  t.after(async () => {
    if (store) await React.act(async () => store.stopRecording());
    if (root) await React.act(async () => root.unmount());
    for (const key of [
      "__meetingConfig",
      "__editorLog",
      "__editorProps",
      "__notes",
      "__setActiveNoteId",
      "__spacesTreeProps",
    ]) {
      delete globalThis[key];
    }
  });
  globalThis.__editorLog = [];
  globalThis.__notes = structuredClone(NOTES);

  const calls = {
    mic: 0,
    system: 0,
    config: [],
    start: 0,
    startSources: [],
    stop: 0,
    send: [],
    updateNote: [],
    trackStops: 0,
    noteOnly: [],
  };
  globalThis.__meetingConfig = async (slotId) => {
    calls.config.push(slotId);
    return { effectiveSelections: [{ capabilityContract: "audio.transcribe", state: "ready" }] };
  };
  const listeners = {};
  let activeSessionId;
  const capture = (name) => (callback) => {
    listeners[name] = callback;
    return () => {
      if (listeners[name] === callback) listeners[name] = null;
    };
  };
  const api = {
    checkSystemAudioAccess: async () => {
      calls.system++;
      return { granted: true, status: "granted", mode: "native", strategy: "native" };
    },
    meetingTranscriptionStart: async (options) => {
      activeSessionId = options.sessionId;
      calls.start += 1;
      calls.startSources.push(options.startSource);
      return { success: true, systemAudioMode: "native", systemAudioStrategy: "native" };
    },
    meetingNoteOpenedWithoutRecording: async (id) => calls.noteOnly.push(id),
    saveNote: async () => ({ success: true, note: globalThis.__notes[12] }),
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async () => {
      calls.stop += 1;
      return { success: true };
    },
    meetingTranscriptionSend: (_chunk, source) => calls.send.push(source),
    updateNote: async (id, updates) => {
      calls.updateNote.push([id, updates]);
      return { success: true };
    },
    getNote: async (id) => globalThis.__notes[id] ?? null,
    onMeetingTranscriptionSegment: capture("segment"),
    onMeetingSpeakerIdentified: capture("speaker"),
    onMeetingSpeakersMerged: capture("merged"),
    onMeetingSessionSpeakerConfigUpdated: capture("speakerConfig"),
    onMeetingTranscriptionError: capture("error"),
    onMeetingTranscriptionFatalError: capture("fatal"),
    onMeetingSystemAudioSilent: capture("silent"),
    onMeetingSystemAudioInterrupted: capture("interrupted"),
    onMeetingSystemAudioResumed: capture("resumed"),
    onMeetingAutoEndRequested: capture("autoEnd"),
    onMeetingDiarizationComplete: capture("diarization"),
  };
  installBrowserGlobals(t, {
    window: { electronAPI: api, setTimeout: (fn, ms) => setTimeout(fn, ms) },
  });
  installMicCaptureGlobals(t);
  // The mic track stopping is what "the recording stopped" means in hardware.
  const track = {
    readyState: "live",
    label: "Fake Mic",
    stop: () => (calls.trackStops += 1),
    getSettings: () => ({}),
  };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
    getVideoTracks: () => [],
  };
  globalThis.navigator.mediaDevices.getUserMedia = async () => {
    calls.mic++;
    return stream;
  };
  const worklets = [];
  const BaseWorklet = globalThis.AudioWorkletNode;
  globalThis.AudioWorkletNode = class extends BaseWorklet {
    constructor(...args) {
      super(...args);
      worklets.push(this);
    }
  };
  const container = installHostDom(t);
  globalThis.document.visibilityState = "visible";
  globalThis.document.hasFocus = () => true;

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-view-switch-test-",
    noExternal: ["@nimiplatform/app-shell", "@nimiplatform/sdk"],
    mockModules: MOCKS,
  });
  const { default: Mount } = await vite.ssrLoadModule("/components/MeetingRecordingMount.tsx");
  const { default: PersonalNotesView } = await vite.ssrLoadModule(
    "/components/notes/PersonalNotesView.tsx"
  );
  store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");

  const Home = () => React.createElement("div", null, "home");
  const { useMeetingAutoTranscriptionCheck } = await vite.ssrLoadModule("/hooks/usePolicy.ts");
  const AutoStartingNotes = (props) =>
    React.createElement(PersonalNotesView, {
      ...props,
      canAutoStartMeeting: useMeetingAutoTranscriptionCheck({ isLoaded: true, isSignedIn: false }),
    });
  const Shell = ({ view, notesProps }) =>
    React.createElement(
      React.Fragment,
      null,
      React.createElement(Mount),
      view === "personal-notes" ? React.createElement(AutoStartingNotes, notesProps) : null,
      view === "home" ? React.createElement(Home) : null
    );
  root = createRoot(container);
  const show = (view, notesProps) =>
    React.act(async () => root.render(React.createElement(Shell, { view, notesProps })));
  const openNote = (id) => React.act(async () => globalThis.__setActiveNoteId(id));
  const say = (text) =>
    React.act(async () =>
      listeners.segment?.({
        text,
        sessionId: activeSessionId,
        source: "mic",
        type: "final",
        timestamp: Date.now(),
      })
    );
  const micChunk = () => worklets[0].port.onmessage({ data: new ArrayBuffer(16) });
  const isRecording = () => store.useMeetingRecordingStore.getState().isRecording;
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const setStartMode = (transcriptionStart) =>
    React.act(async () =>
      usePolicyStore.setState({
        status: "managed",
        appVersion: "1.11.1",
        policy: {
          version: 1,
          transcription: { allowedModes: ["openwhispr", "local"], allowedByokProviders: [] },
          llm: { allowedModes: ["openwhispr"], allowedByokProviders: [] },
          features: {},
          meetings: { transcriptionStart },
          sharing: { externalLinkSharing: "allowed" },
          dataRetention: {
            audioRetentionMaxDays: null,
            localHistoryMode: "user_choice",
            cloudBackupAllowed: true,
          },
          minAppVersion: null,
        },
      })
    );
  const setUnmanaged = () =>
    React.act(async () =>
      usePolicyStore.setState({ status: "unmanaged", policy: null, appVersion: "1.11.1" })
    );
  const lifecycle = await vite.ssrLoadModule("/services/nimiShellLifecycle.ts");
  return {
    store,
    show,
    openNote,
    say,
    micChunk,
    isRecording,
    calls,
    setStartMode,
    setUnmanaged,
    lifecycle,
  };
}

test("#1685: switching views and notes mid-recording never stops the recording", async (t) => {
  const { store, show, openNote, say, micChunk, isRecording, calls } = await setup(t);
  await show("personal-notes");
  assert.deepEqual(globalThis.__editorLog, [["mount", 11]]);

  // The note's record button (NoteEditor -> onStartRecording).
  await React.act(async () => globalThis.__editorProps.onStartRecording());
  assert.equal(isRecording(), true);
  assert.equal(store.useMeetingRecordingStore.getState().recordingNoteId, 11);
  await say("first words");

  // Note switch: NoteEditor is keyed by note id, so it unmounts and remounts.
  await openNote(12);
  assert.deepEqual(globalThis.__editorLog.slice(-2), [
    ["unmount", 11],
    ["mount", 12],
  ]);
  assert.equal(isRecording(), true, "a note switch keeps recording");

  // Folder or space overview: no active note, so ContainerOverview replaces NoteEditor.
  await openNote(null);
  await openNote(12);
  assert.equal(isRecording(), true, "the overview keeps recording");

  // View switch: the whole notes view unmounts.
  await show("home");
  assert.deepEqual(globalThis.__editorLog.slice(-1), [["unmount", 12]]);
  assert.equal(isRecording(), true, "a view switch keeps recording");
  assert.equal(calls.stop, 0, "no meeting-transcription-stop was sent");
  assert.equal(calls.trackStops, 0, "the mic track was never stopped");

  // Audio keeps reaching main while the notes view is gone.
  const sentBefore = calls.send.length;
  micChunk();
  assert.deepEqual(calls.send.slice(sentBefore), ["mic"]);
  await say("said while on Home");

  // A view with nothing mounted, then back to the recording note.
  await show(null);
  await show("personal-notes");
  await openNote(11);
  assert.equal(globalThis.__editorProps.note.id, 11);
  assert.equal(globalThis.__editorProps.isRecording, true, "returning shows the live recording");
  assert.equal(calls.stop, 0);

  // The floating pill's Stop (MeetingRecordingPill calls stopRecording() with no
  // arguments) while another view is open: main commits the terminal result;
  // the renderer must retain its presentation without overwriting that commit.
  await show("home");
  await React.act(async () => store.stopRecording());
  assert.equal(calls.stop, 1);
  assert.equal(store.useMeetingRecordingStore.getState().finalizationOutcome, "saved");
  assert.equal(calls.updateNote.length, 0, "renderer must not rewrite main's terminal commit");
  assert.match(store.useMeetingRecordingStore.getState().transcript, /first words/);
  assert.match(store.useMeetingRecordingStore.getState().transcript, /said while on Home/);
});

// Control: the counters above are not vacuous, because an explicit Stop registers.
test("#1685 control: the note's Stop button does stop and is counted", async (t) => {
  const { show, isRecording, calls } = await setup(t);
  await show("personal-notes");
  await React.act(async () => globalThis.__editorProps.onStartRecording());
  assert.equal(isRecording(), true);

  await React.act(async () => globalThis.__editorProps.onStopRecording());

  assert.equal(isRecording(), false);
  assert.equal(calls.stop, 1);
  assert.equal(calls.trackStops, 1);
});

test("a meeting request records when unmanaged, and is suppressed under manual managed policy", async (t) => {
  const { show, openNote, isRecording, calls, setStartMode, setUnmanaged, store } = await setup(t);
  const handled = [];
  const request = (extra) => ({
    meetingRecordingRequest: { noteId: 11, folderId: null, event: null, ...extra },
    onMeetingRecordingRequestHandled: () => handled.push(extra.noteSessionId),
  });

  await setStartMode("manual");
  const calendarJoin = request({ trigger: "calendar-join", noteSessionId: "join" });
  await show("personal-notes", calendarJoin);
  assert.equal(calls.start, 0, "manual opens the note without capturing");
  assert.deepEqual(calls.noteOnly, ["join"]);
  assert.deepEqual(handled, ["join"]);

  await setUnmanaged();
  await openNote(12);
  await openNote(11);
  assert.equal(calls.start, 0, "a suppressed request is not replayed");

  await show(
    "personal-notes",
    request({ trigger: "calendar-join", startSource: "calendar-join", noteSessionId: "next" })
  );
  assert.equal(calls.start, 1, "unmanaged policy records");
  assert.equal(isRecording(), true);
  await React.act(async () => store.stopRecording());

  await show(
    "personal-notes",
    request({ trigger: "hotkey", startSource: "hotkey", noteSessionId: "hotkey" })
  );
  assert.equal(calls.start, 2, "the hotkey starts explicitly");
  assert.equal(isRecording(), true);
  assert.deepEqual(calls.noteOnly, ["join"]);
  assert.deepEqual(calls.startSources, ["calendar-join", "hotkey"]);
});

test("a resumed meeting waits for its saved transcript before starting capture", async (t) => {
  const { show, openNote, calls, setUnmanaged, store, say } = await setup(t);
  const savedNote = { ...globalThis.__notes[11], transcript: "Saved before resuming." };
  delete globalThis.__notes[11];
  await setUnmanaged();
  const handled = [];
  await show("personal-notes", {
    meetingRecordingRequest: {
      noteId: 11,
      folderId: null,
      event: null,
      trigger: "calendar-join",
    },
    onMeetingRecordingRequestHandled: () => handled.push(true),
  });
  assert.equal(calls.start, 0, "capture cannot start from an unloaded note");
  assert.deepEqual(
    handled,
    [],
    "the request waits for the note instead of consuming an empty seed"
  );

  globalThis.__notes[11] = savedNote;
  await openNote(11);

  assert.equal(calls.start, 1);
  assert.deepEqual(handled, [true]);
  assert.equal(
    store.useMeetingRecordingStore.getState().segments[0].text,
    "Saved before resuming."
  );
  await say("Words after resuming.");
  await React.act(async () => store.stopRecording());
  assert.equal(store.useMeetingRecordingStore.getState().finalizationOutcome, "saved");
  assert.equal(calls.updateNote.length, 0, "renderer must not rewrite main's terminal commit");
  assert.match(store.useMeetingRecordingStore.getState().transcript, /Saved before resuming\./);
  assert.match(store.useMeetingRecordingStore.getState().transcript, /Words after resuming\./);
});

test("a pending automatic start is consumed before a notes-view remount and cannot replay after suppression", async (t) => {
  const access = Promise.withResolvers();
  const nativeAccess = { granted: true, status: "granted", mode: "native", strategy: "native" };
  t.after(() => access.resolve(nativeAccess));
  const { show, calls, setStartMode, setUnmanaged, isRecording } = await setup(t);
  globalThis.window.electronAPI.checkSystemAudioAccess = () => access.promise;
  await setUnmanaged();
  let pendingRequest = {
    noteId: 11,
    folderId: null,
    event: null,
    trigger: "calendar-join",
    noteSessionId: "pending",
  };
  let handled = 0;
  const notesProps = () => ({
    meetingRecordingRequest: pendingRequest,
    onMeetingRecordingRequestHandled: () => {
      handled++;
      pendingRequest = null;
    },
  });
  await show("personal-notes", notesProps());
  assert.equal(pendingRequest, null, "the parent must stop handing out an in-flight request");
  assert.equal(handled, 1);
  await show("home");
  await show("personal-notes", notesProps());
  await setStartMode("manual");
  await React.act(async () => {
    access.resolve(nativeAccess);
    await new Promise(setImmediate);
  });
  assert.equal(isRecording(), false);
  assert.deepEqual(calls.noteOnly, ["pending"]);
  await setUnmanaged();
  await show("home");
  await show("personal-notes", notesProps());
  assert.equal(handled, 1);
  assert.equal(calls.start, 0);
});

test("Record starts from a note opened without recording once policy allows Nimi AI", async (t) => {
  const { show, isRecording, calls, setStartMode, setUnmanaged } = await setup(t);
  await setStartMode("manual");
  await show("personal-notes", {
    meetingRecordingRequest: {
      noteId: 11,
      folderId: null,
      event: null,
      trigger: "calendar-join",
      noteSessionId: "join",
    },
    onMeetingRecordingRequestHandled: () => {},
  });
  assert.equal(calls.start, 0);
  assert.equal(isRecording(), false);

  // Managed enterprise policies fail closed for Nimi AI until unmanaged.
  await React.act(async () => globalThis.__editorProps.onStartRecording());
  assert.equal(calls.start, 0);
  assert.equal(isRecording(), false);

  await setUnmanaged();
  await React.act(async () => globalThis.__editorProps.onStartRecording());
  assert.equal(calls.start, 1, "pressing Record starts once unmanaged");
  assert.equal(isRecording(), true);
});

test("new and selected notes never capture or submit audio with mic permission", async (t) => {
  const { show, calls, setStartMode, setUnmanaged, openNote } = await setup(t);
  globalThis.localStorage.setItem("micPermissionGranted", "true");
  await setStartMode("manual");
  await show("personal-notes");
  await React.act(async () => globalThis.__spacesTreeProps.onNewNote(1, null));
  await setUnmanaged();
  await openNote(11);
  await React.act(async () => globalThis.__spacesTreeProps.onNewNote(1, null));
  assert.equal(globalThis.__editorProps.note.id, 12);
  await openNote(11);
  await openNote(12);
  assert.deepEqual(calls.config, []);
  assert.equal(calls.mic, 0);
  assert.equal(calls.system, 0);
  assert.equal(calls.start, 0);
  assert.deepEqual(calls.send, []);
});

test("Record checks the effective transcription model before mic, system audio and main", async (t) => {
  const { show, calls, setUnmanaged, openNote, store } = await setup(t);
  await setUnmanaged();
  await show("personal-notes");
  await openNote(12);
  const record = () => React.act(async () => globalThis.__editorProps.onStartRecording());
  const ready = globalThis.__meetingConfig;
  const states = [];
  t.after(store.useMeetingRecordingStore.subscribe((state) => states.push(state.isRecording)));
  for (const selections of [
    [],
    [{ capabilityContract: "text.generate", state: "ready" }],
    [{ capabilityContract: "audio.transcribe", state: "unconfigured" }],
    null,
  ]) {
    globalThis.__meetingConfig = async (slotId) => {
      calls.config.push(slotId);
      if (!selections) throw new Error("ai-config-not-found");
      return { effectiveSelections: selections };
    };
    await record();
    const error = store.useMeetingRecordingStore.getState().error;
    assert.equal(error, "managedConfig:notes.meeting.noProviderSelected");
  }
  assert.deepEqual(calls.config, Array(4).fill("transcribe"));
  assert.equal(states.includes(true), false);
  assert.equal(calls.mic, 0);
  assert.equal(calls.system, 0);
  assert.equal(calls.start, 0);
  assert.deepEqual(calls.send, []);
  globalThis.__meetingConfig = ready;
  await record();
  assert.deepEqual(calls.startSources, ["record-button"]);
  assert.equal(calls.mic, 1);
  assert.equal(store.useMeetingRecordingStore.getState().recordingNoteId, 12);
});

test("revoking access during the model lookup prevents late capture", async (t) => {
  const { show, calls, lifecycle, setUnmanaged, isRecording } = await setup(t);
  await setUnmanaged();
  await show("personal-notes");
  const lookup = Promise.withResolvers();
  const entered = Promise.withResolvers();
  globalThis.__meetingConfig = () => {
    entered.resolve();
    return lookup.promise;
  };
  await React.act(async () => {
    const pending = globalThis.__editorProps.onStartRecording();
    await entered.promise;
    lifecycle.publishNimiShellLifecycle({
      status: "revoked",
      clearPrivateState: true,
      stopActiveCapture: true,
    });
    lookup.resolve({
      effectiveSelections: [{ capabilityContract: "audio.transcribe", state: "ready" }],
    });
    await pending;
  });
  assert.equal(isRecording(), false);
  assert.equal(calls.start, 0);
  assert.equal(calls.mic, 0);
  assert.equal(calls.system, 0);
  assert.deepEqual(calls.send, []);
});

test("failed model checks release meeting navigation without capturing or replaying", async (t) => {
  const { show, calls, setUnmanaged, openNote } = await setup(t);
  await setUnmanaged();
  const ready = globalThis.__meetingConfig;
  globalThis.__meetingConfig = async () => ({ effectiveSelections: [] });
  for (const trigger of ["calendar-join", "hotkey"]) {
    await show("personal-notes", {
      meetingRecordingRequest: {
        noteId: 11,
        folderId: null,
        trigger,
        startSource: trigger,
        noteSessionId: trigger,
      },
      onMeetingRecordingRequestHandled() {},
    });
  }
  assert.deepEqual(calls.noteOnly, ["calendar-join", "hotkey"]);
  globalThis.__meetingConfig = ready;
  await openNote(12);
  await openNote(11);
  assert.equal(calls.start, 0);
  assert.equal(calls.mic, 0);
  assert.equal(calls.system, 0);
});

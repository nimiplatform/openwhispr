const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

function makeSyntheticSpeechWav(durationSeconds = 0.5, sampleRate = 16000) {
  const frameCount = Math.floor(durationSeconds * sampleRate);
  const pcmBytes = frameCount * 2;
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(pcmBytes, 40);
  for (let i = 0; i < frameCount; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

test("src-electron/main.mjs onSessionInvalidated has zero cause.retryable retention and stops capture", () => {
  const hostSource = fs.readFileSync(
    path.join(__dirname, "../../src-electron/main.mjs"),
    "utf8"
  );
  assert.doesNotMatch(hostSource, /retryable/, "onSessionInvalidated must never retain on cause.retryable");
  assert.match(hostSource, /onSessionInvalidated:\s*\(\)\s*=>\s*\{/);
  assert.match(hostSource, /nimiAI\.invalidate\(\)/);
  assert.match(hostSource, /stopActiveCapture\?\.\("session-invalidated"\)/);
  assert.match(hostSource, /resetNimiSessionWindows\(\)/);
});

test("ipcHandlers._stopActiveCapture stops active meeting transcription and all native capture helpers on quit and invalidation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-capture-disposal-"));
  const handlers = new Map();
  const listeners = new Map();
  const owner = Object.assign(new EventEmitter(), {
    id: 41,
    isDestroyed: () => false,
    send: () => {},
  });
  const win = { isDestroyed: () => false, webContents: owner };
  const originalLoad = Module._load;
  const stubElectron = {
    app: {
      getPath: () => root,
      getAppPath: () => process.cwd(),
      getName: () => "test",
      getVersion: () => "1.12.8",
      isReady: () => false,
      isPackaged: false,
      on() {},
      requestSingleInstanceLock: () => true,
    },
    ipcMain: {
      handle: (name, fn) => handlers.set(name, fn),
      on: (name, fn) => listeners.set(name, fn),
      removeHandler() {},
    },
    BrowserWindow: { fromWebContents: () => win, getAllWindows: () => [win] },
    net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
    shell: {},
    dialog: {
      showSaveDialog: async () => ({ canceled: true, filePath: "" }),
    },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 720 } }) },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    session: { fromPartition: () => ({}) },
    clipboard: {},
    nativeImage: {},
    globalShortcut: {},
    utilityProcess: {},
    MessageChannelMain: class {},
  };

  function anything() {
    return new Proxy(function () {}, {
      get(_target, key) {
        if (key === "then") return undefined;
        if (key === Symbol.toPrimitive) return () => "";
        return anything();
      },
      apply() {
        return anything();
      },
    });
  }

  Module._load = function (request, parent, isMain) {
    if (request === "electron") return stubElectron;
    if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
    if (request === "./tokenStore")
      return {
        getState: () => ({ token: null, generation: 0 }),
        getGeneration: () => 0,
        subscribe() {},
      };
    return originalLoad.call(this, request, parent, isMain);
  };
  const ipcPath = require.resolve("../../src/helpers/ipcHandlers");
  const dbPath = require.resolve("../../src/helpers/database");
  const aiPath = require.resolve("../../src/helpers/nimiAI");
  delete require.cache[ipcPath];
  delete require.cache[dbPath];
  delete require.cache[aiPath];

  const Database = require(dbPath);
  const ai = require(aiPath);
  const IPC = require(ipcPath);
  const database = new Database();
  database.setActiveAccountId(null);

  const stops = { tap: 0, linux: 0, winLoopback: 0, aec: 0, userRecording: [] };
  const { withDevicePolicy } = require("./harness/devicePolicy");
  const ipcContext = withDevicePolicy(
    new Proxy(
      {
        databaseManager: database,
        workspaceHandlers: new Map(),
        registerWorkspaceHandler: IPC.prototype.registerWorkspaceHandler,
        activeMeetingSpeakerConfig: null,
        audioTapManager: {
          isSupported: () => false,
          stop: async () => {
            stops.tap++;
          },
        },
        linuxPortalAudioManager: {
          stop: async () => {
            stops.linux++;
          },
        },
        windowsLoopbackAudioManager: {
          getCapability: async () => ({ available: false }),
          stop: async () => {
            stops.winLoopback++;
          },
        },
        meetingAecManager: {
          stop: async () => {
            stops.aec++;
          },
        },
        meetingDetectionEngine: {
          beginRecordingSession: async () => {},
          endRecordingSession() {},
          setUserRecording(active) {
            stops.userRecording.push(active);
          },
          recordMeetingAudioChunk() {},
        },
        _asyncMirrorWrite() {},
        windowManager: { controlPanelWindow: win },
      },
      { get: (value, key) => (key in value ? value[key] : anything()) }
    )
  );
  IPC.prototype.setupHandlers.call(ipcContext);

  const uploadedArtifacts = new Map();
  let seq = 0;
  ai.bindServices({
    ai: {
      artifacts: {
        uploadStream: async ({ mimeType, body }) => {
          const artifactId = `artifact-${++seq}`;
          uploadedArtifacts.set(artifactId, Buffer.from(body));
          return { artifactId, mimeType, sizeBytes: body.byteLength };
        },
      },
      scenario: {
        execute: async (spec) => ({
          output: {
            type: "text-generate",
            finishReason: "stop",
            items: [{ type: "text", text: `Edited: ${spec.messages.at(-1).text}` }],
          },
        }),
      },
      scenarioJobs: {
        submit: async (spec) => {
          const jobId = `job-${++seq}`;
          const job = {
            jobId,
            scenarioType: spec.type,
            status: "completed",
            submissionOutcome: "accepted",
            artifacts: [],
            progressPercent: 100,
            progressCurrentStep: 0,
            progressTotalSteps: 0,
            reasonCode: "action-executed",
            reasonDetail: "",
            traceId: "capture-disposal-test",
            createdAt: null,
            updatedAt: null,
            transcriptionText: "Synthetic short dictation phrase.",
            transcription: {
              status: "transcribed",
              text: "Synthetic short dictation phrase.",
              language: "en",
              words: [],
            },
          };
          uploadedArtifacts.set(jobId, job);
          return { job };
        },
        get: async (jobId) => ({ job: uploadedArtifacts.get(jobId) }),
        cancel: async () => ({ canceled: true }),
      },
    },
  });

  t.after(() => {
    ai.invalidate();
    ipcContext.metaActivation?.dispose?.();
    ipcContext.productEvents?.dispose?.();
    database.db.close();
    Module._load = originalLoad;
    delete require.cache[ipcPath];
    delete require.cache[dbPath];
    delete require.cache[aiPath];
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. Synthetic audio dictation -> text editing -> note save -> Markdown/Text export safety.
  const wav = makeSyntheticSpeechWav(0.5, 16000);
  const dictated = await ai.commandHandlers["openwhispr.ai.transcribe"]({
    event: { sender: owner },
    payload: { requestId: "synth-dictation", audio: wav, mimeType: "audio/wav", language: "en" },
  });
  assert.equal(dictated.transcript.text, "Synthetic short dictation phrase.");

  const edited = await ai.commandHandlers["openwhispr.ai.edit-text"]({
    event: { sender: owner },
    payload: {
      requestId: "synth-edit",
      text: dictated.transcript.text,
      systemPrompt: "Polish dictation.",
    },
  });
  assert.equal(edited.text, "Edited: Synthetic short dictation phrase.");

  const savedNote = database.saveNote("Synthetic Dictation", edited.text, "personal").note;
  const exportMdPath = path.join(root, "synthetic-export.md");
  stubElectron.dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportMdPath });
  const exportRes = await handlers.get("export-note")({ sender: owner }, savedNote.id, "md");
  assert.equal(exportRes.success, true);
  assert.equal(fs.readFileSync(exportMdPath, "utf8"), "Edited: Synthetic short dictation phrase.");

  // 2. Active meeting capture teardown on session invalidation and app quit.
  const meetingNote = database.saveNote("Live Capture Note", "", "meeting").note;
  const started = await handlers.get("meeting-transcription-start")(
    { sender: owner },
    { sessionId: "capture-stop-session", noteId: meetingNote.id, language: "en" }
  );
  assert.equal(started.success, true);

  await ipcContext._stopActiveCapture("app-quit");
  assert.ok(stops.tap >= 1, "audioTapManager.stop() must be called");
  assert.ok(stops.linux >= 1, "linuxPortalAudioManager.stop() must be called");
  assert.ok(stops.winLoopback >= 1, "windowsLoopbackAudioManager.stop() must be called");
  assert.ok(stops.aec >= 1, "meetingAecManager.stop() must be called");
  assert.equal(stops.userRecording.at(-1), false, "meetingDetectionEngine must clear user recording");

  // Starting a fresh session after invalidation/teardown works cleanly without leaked active state.
  const restarted = await handlers.get("meeting-transcription-start")(
    { sender: owner },
    { sessionId: "capture-restarted-session", noteId: meetingNote.id, language: "en" }
  );
  assert.equal(restarted.success, true);

  // Unconditional invalidation aborts active meeting work and stops capture cleanly.
  ai.invalidate();
  await ipcContext._stopActiveCapture("session-invalidated");
  assert.equal(stops.userRecording.at(-1), false);
});

test("renderer meetingRecordingStore releases mic tracks and AudioContext on pagehide and on Nimi revocation", async (t) => {
  const windowListeners = new Map();
  let stoppedTracks = 0;
  let closedContexts = 0;
  installMicCaptureGlobals(t);
  const origGetUserMedia = navigator.mediaDevices.getUserMedia;
  const track = {
    readyState: "live",
    label: "Test Mic",
    enabled: true,
    stop() {
      stoppedTracks += 1;
      this.readyState = "ended";
    },
    getSettings: () => ({}),
  };
  navigator.mediaDevices.getUserMedia = async () => ({
    getTracks: () => [track],
    getAudioTracks: () => [track],
    getVideoTracks: () => [],
  });
  const OrigAudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class TrackingAudioContext extends OrigAudioContext {
    async close() {
      closedContexts += 1;
      return super.close();
    }
  };
  t.after(() => {
    navigator.mediaDevices.getUserMedia = origGetUserMedia;
    globalThis.AudioContext = OrigAudioContext;
  });

  const noopListener = () => () => {};
  const api = {
    checkSystemAudioAccess: async () => ({
      granted: true,
      status: "granted",
      mode: "native",
      strategy: "native",
    }),
    meetingTranscriptionStart: async () => ({
      success: true,
      systemAudioMode: "native",
      systemAudioStrategy: "native",
    }),
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async () => ({ success: true }),
    meetingTranscriptionSend: () => {},
    getNote: async () => null,
    updateNote: async () => ({ success: true }),
    onMeetingTranscriptionSegment: noopListener,
    onNoteDeleted: noopListener,
    onNoteUpdated: noopListener,
    onNoteSynced: noopListener,
    onFolderDeleted: noopListener,
    onMeetingSpeakerIdentified: noopListener,
    onMeetingSpeakersMerged: noopListener,
    onMeetingSessionSpeakerConfigUpdated: noopListener,
    onMeetingTranscriptionError: noopListener,
    onMeetingTranscriptionFatalError: noopListener,
    onMeetingSystemAudioSilent: noopListener,
    onMeetingDiarizationComplete: noopListener,
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: api,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      addEventListener: (type, listener) => {
        windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
      },
      removeEventListener: (type, listener) => {
        windowListeners.set(
          type,
          (windowListeners.get(type) ?? []).filter((candidate) => candidate !== listener)
        );
      },
    },
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-pagehide-",
    mockModules: {
      "/services/nimiClient":
        "export async function prepareNimiAIWork(signal) { signal?.throwIfAborted(); }",
    },
  });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const lifecycle = await vite.ssrLoadModule("/services/nimiShellLifecycle.ts");

  // Case A: pagehide stops mic tracks and closes AudioContext synchronously.
  assert.equal(
    await store.startRecording({ noteId: 7, noteTitle: "Pagehide", folderId: null }),
    true
  );
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, true);
  for (const listener of windowListeners.get("pagehide") ?? []) listener({});
  assert.ok(stoppedTracks >= 1, "pagehide must synchronously stop live mic tracks");
  assert.ok(closedContexts >= 1, "pagehide must close AudioContext");
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(store.useMeetingRecordingStore.getState().micCaptureStatus, "inactive");

  // Case B: Nimi revocation stops an active meeting recording cleanly.
  stoppedTracks = 0;
  closedContexts = 0;
  track.readyState = "live";
  assert.equal(
    await store.startRecording({ noteId: 8, noteTitle: "Revoked", folderId: null }),
    true
  );
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, true);
  lifecycle.publishNimiShellLifecycle({
    status: "revoked",
    scope: null,
    viewKey: null,
    retained: false,
    clearPrivateState: true,
    stopActiveCapture: true,
  });
  assert.ok(stoppedTracks >= 1, "revocation must immediately stop live mic tracks");
  for (
    let i = 0;
    i < 50 &&
    (store.useMeetingRecordingStore.getState().isRecording ||
      store.useMeetingRecordingStore.getState().isFinalizing);
    i++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(store.useMeetingRecordingStore.getState().isFinalizing, false);
  assert.ok(closedContexts >= 1, "revocation must close AudioContext");
});

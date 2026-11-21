const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  managedPolicy,
  assemblyAiPolicy,
  setManagedBedrockCleanup,
  loadAssemblyAiDictationCatalog,
} = require("./harness/policyFixtures");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.sttConfig = { success: true };
    FakeAudioManager.instance = this;
  }
  getState() {
    return {};
  }
  setCallbacks(callbacks) {
    this.callbacks = callbacks;
  }
  setVoiceAgentRequested() {}
  setAssistantSelectionContext() {}
  setTranslationRequested() {}
  shouldUseStreaming() {
    return false;
  }
  isSttConfigStale() {
    return false;
  }
  prepareMicCapture() { this.prepared = true; }
  cancelPreparedMicCapture() {}
  cleanup() {}
  async startRecording() {
    this.started = true;
    return true;
  }
}
`;

async function setup(t) {
  let root = null;
  let prepare;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: (callback) => {
          prepare = callback;
          return () => {};
        },
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        dictationLifecycleStateChanged: async () => true,
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-recording-policy-refusal-",
    mockModules: { "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE },
  });
  await (await vite.ssrLoadModule("/i18n.ts")).default.changeLanguage("en");
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: FakeAudioManager } = await vite.ssrLoadModule("/helpers/audioManager");
  useSettingsStore.setState({
    transcriptionMode: "local",
    useLocalWhisper: true,
    localTranscriptionProvider: "whisper",
    whisperModel: "small",
  });
  const toasts = [];
  let api;
  function Harness() {
    api = useAudioRecording((config) => toasts.push(config), { onDemoEvent: () => {} });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  return {
    api,
    toasts,
    usePolicyStore,
    useSettingsStore,
    prepare,
    vite,
    manager: FakeAudioManager.instance,
  };
}

const policyState = (transcription) => ({
  status: "managed",
  appVersion: "1.11.1",
  policy: { ...managedPolicy({ transcription }), features: { agentEnabled: true } },
});

for (const [label, transcription] of [
  ["an unapproved model", { allowedModes: ["local"], allowedLocalModels: ["base"] }],
  ["Local off with nowhere to move", { allowedModes: [], allowedLocalModels: null }],
]) {
  test(`a dictation refused under managed policy (${label}) fails closed`, async (t) => {
    const { api, toasts, usePolicyStore } = await setup(t);
    usePolicyStore.setState(policyState(transcription));
    await React.act(async () => {
      assert.equal(await api.startRecording(), false);
    });
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].title, "Managed by your organization");
  });
}

test("refusals another model wouldn't fix stay generic, without a Settings link", async (t) => {
  const { api, toasts, usePolicyStore } = await setup(t);
  usePolicyStore.setState({ status: "loading", policy: null, appVersion: null });
  await React.act(async () => {
    assert.equal(await api.startRecording(), false);
  });
  assert.equal(toasts[0].title, "Managed by your organization");
  assert.equal(toasts[0].actions, undefined);
});

test("a refusal from main keeps its message and gains the Settings link on the error card", async (t) => {
  const { toasts, manager } = await setup(t);
  await React.act(async () => {
    manager.callbacks.onError({
      title: "Transcription Error",
      description: "Transcription failed: refused",
      code: "POLICY_MODEL_BLOCKED",
    });
  });
  const card = toasts.at(-1);
  assert.equal(card.presentation, "dictation-error");
  assert.ok(card.actions.some((action) => action.icon === "settings"));
});

test("mic preparation and start fail closed under managed policies and proceed when unmanaged", async (t) => {
  const { api, manager, prepare, usePolicyStore } = await setup(t);
  usePolicyStore.setState(assemblyAiPolicy(true, true));
  await React.act(async () => prepare());
  assert.equal(Boolean(manager.prepared), false);
  await React.act(async () => assert.equal(await api.startRecording(), false));
  assert.equal(Boolean(manager.started), false);

  usePolicyStore.setState({ status: "unmanaged", policy: null, appVersion: "1.12.0" });
  await React.act(async () => prepare());
  assert.equal(Boolean(manager.prepared), true);
  await React.act(async () => assert.equal(await api.startRecording(), true));
  assert.equal(Boolean(manager.started), true);
});

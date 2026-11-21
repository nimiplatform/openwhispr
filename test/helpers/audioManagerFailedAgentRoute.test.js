const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

const TRANSCRIPT = "Nova, this is a long note about the quarterly plan.";

// The STT response (HTTP for BYOK, cloudTranscribe for Cloud) and the OS
// selection capture are stubbed, along with the harness's settings, service
// and endpoint seams. The real processAudio -> provider -> agent route ->
// processAgentCommand -> pipeline catch -> saveFailedTranscription chain runs.
async function runAgentDictation(
  t,
  { sttResponse, settings = {}, electronAPI = {}, onManager = () => {} }
) {
  const originalContext = globalThis.OfflineAudioContext;
  globalThis.OfflineAudioContext = class {
    decodeAudioData() {
      const samples = new Float32Array(8);
      return Promise.resolve({
        sampleRate: 16000,
        numberOfChannels: 1,
        getChannelData: () => samples,
      });
    }
  };
  t.after(() => {
    if (originalContext === undefined) delete globalThis.OfflineAudioContext;
    else globalThis.OfflineAudioContext = originalContext;
  });

  const { window, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-failed-agent-route-test-",
    settingsKey: "__failedAgentRouteSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionBaseUrl: "https://stt.example.com/v1",
      cloudTranscriptionModel: "whisper-1",
      allowLocalFallback: false,
      dataRetentionEnabled: true,
      audioRetentionDays: 0,
      useDictationAgent: true,
      dictationAgentMode: "local",
      dictationAgentModel: "local-model",
      ...settings,
    },
    mockModules: {
      "/services/SyncService.js": "export const syncService = { debouncedPush() {} };",
      "/services/ReasoningService":
        "export default class ReasoningService { static cancelAllRequests() {} static async isAvailable() { return true; } }",
      "/config/prompts": "export const resolvePrompt = () => 'agent prompt';",
      "/services/nimiRecording":
        "export const transcribeNimiRecording = (...args) => globalThis.__failedAgentRouteTranscribe(...args);",
    },
  });
  window.localStorage.setItem("agentName", "Nova");

  const saved = [];
  const errors = [];
  globalThis.__failedAgentRouteTranscribe = async () => {
    if (typeof sttResponse === "function") return sttResponse();
    return { transcript: { status: "transcribed", text: TRANSCRIPT }, chunks: [] };
  };
  t.after(() => delete globalThis.__failedAgentRouteTranscribe);
  window.electronAPI = {
    // The OS cannot verify the selection: neither "selected" nor caret/standalone.
    captureSelectedText: async () => ({ status: "error" }),
    saveTranscription: async (...args) => {
      saved.push(args);
      return { id: 1 };
    },
    ...electronAPI,
  };

  const audio = new Blob(["synthetic audio"], { type: "audio/webm" });
  const manager = createManager({
    isProcessing: true,
    lastAudioBlob: audio,
    _processingCancellationGeneration: 0,
    _streamingCancellationGeneration: 0,
    _streamingStopPromise: null,
    _activeTranscriptionAbortController: null,
    _localSpeechGateState: null,
    getEffectiveSttLanguage: () => "auto",
    getCustomDictionaryPrompt: () => "",
    onStateChange() {},
    onError: (error) => errors.push(error),
  });
  onManager(manager);

  await manager.processAudio(audio);

  return { saved, errors };
}

const sttOk = () => ({ transcript: { status: "transcribed", text: TRANSCRIPT }, chunks: [] });

test("a transcript that succeeded is not lost when the agent selection edit fails", async (t) => {
  const { saved, errors } = await runAgentDictation(t, { sttResponse: sttOk });

  assert.equal(errors[0]?.code, "SELECTION_EDIT_CAPTURE_FAILED", "the edit failure is reported");
  assert.equal(errors[0]?.transcript, TRANSCRIPT, "the failure pill offers the transcript");
  assert.equal(saved.length, 1, "one history entry is saved");
  const [text, rawText, options] = saved[0];
  assert.equal(text, TRANSCRIPT, "the transcribed text is kept in the saved entry");
  assert.equal(rawText, TRANSCRIPT, "the transcribed text is kept as the raw transcript");
  assert.equal(options.status, "failed");
  assert.equal(options.errorCode, "SELECTION_EDIT_CAPTURE_FAILED");
});

test("the kept transcript never serializes with the error", async (t) => {
  let thrown;
  await runAgentDictation(t, {
    sttResponse: sttOk,
    onManager(manager) {
      const processTranscriptionWithNimi = manager.processTranscriptionWithNimi.bind(manager);
      manager.processTranscriptionWithNimi = async (...args) => {
        try {
          return await processTranscriptionWithNimi(...args);
        } catch (error) {
          thrown = error;
          throw error;
        }
      };
    },
  });

  // attachTranscript attaches transcript on processAudio's catch around processTranscriptionWithNimi
  assert.equal(thrown?.selectionEditFatal, true);
  assert.equal(Object.keys(thrown).includes("transcript"), false);
  assert.doesNotMatch(JSON.stringify({ ...thrown, nested: { error: thrown } }), /quarterly plan/);
});

test("a dictation cancelled during the selection edit saves nothing", async (t) => {
  let manager;
  const { saved, errors } = await runAgentDictation(t, {
    sttResponse: sttOk,
    onManager: (created) => {
      manager = created;
    },
    electronAPI: {
      captureSelectedText: async () => {
        manager._processingCancellationGeneration += 1;
        return { status: "error" };
      },
    },
  });

  assert.equal(saved.length, 0);
  assert.equal(errors.length, 0);
});

test("a failure before any transcript exists still saves empty text", async (t) => {
  const { saved, errors } = await runAgentDictation(t, {
    sttResponse: () => {
      throw Object.assign(new Error("boom"), { code: "PROVIDER_UNAVAILABLE" });
    },
  });

  assert.equal(errors[0]?.code, "PROVIDER_UNAVAILABLE", "the STT failure is what is reported");
  assert.equal(errors[0]?.transcript, undefined);
  assert.equal(saved.length, 1, "one history entry is saved");
  const [text, rawText, options] = saved[0];
  assert.equal(text, "");
  assert.equal(rawText, null);
  assert.equal(options.status, "failed");
  assert.equal("clientTranscriptionId" in options, false);
});

test("only a selection edit failure carries the transcript out", async (t) => {
  const shared = new Error("opencc-js failed to load");
  const nonFatal = await runAgentDictation(t, {
    sttResponse: sttOk,
    onManager(manager) {
      manager.processTranscriptionWithNimi = async () => {
        throw shared;
      };
    },
  });
  assert.equal(shared.transcript, undefined);
  assert.equal(nonFatal.errors[0]?.transcript, undefined);

  const editFailure = Object.assign(new Error("edit failed"), { selectionEditFatal: true });
  const fatal = await runAgentDictation(t, {
    sttResponse: sttOk,
    onManager(manager) {
      manager.processTranscriptionWithNimi = async () => {
        throw editFailure;
      };
    },
  });
  assert.equal(editFailure.transcript, TRANSCRIPT);
  assert.equal(fatal.errors[0]?.transcript, TRANSCRIPT);
});

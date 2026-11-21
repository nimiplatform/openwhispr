const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("meetingRecordingStore still loads under the renderer harness after the reducer extraction", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-store-import-test-",
  });

  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const reducer = await vite.ssrLoadModule("/stores/meetingSegmentReducer.ts");

  assert.equal(typeof store.startRecording, "function");
  assert.equal(typeof store.useMeetingRecordingStore?.getState, "function");
  assert.equal(typeof reducer.reduceMeetingSegmentEvent, "function");
  const initial = store.useMeetingRecordingStore.getState();
  assert.deepEqual(initial.segments, []);
  assert.equal(initial.micPartial, "");
  assert.equal(initial.systemPartial, "");
});

test("Nimi meeting prepare forwards preferred language and merged personal/shared dictionary prompt", async (t) => {
  const calls = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        meetingTranscriptionPrepare: async (options) => {
          calls.push(options);
          return { success: true };
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-nimi-prepare-",
    mockModules: {
      "/services/nimiClient":
        "export const prepareNimiAIWork = async (signal) => { signal?.throwIfAborted(); };",
    },
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { prepareTranscription } = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");

  useSettingsStore.setState({
    preferredLanguage: "en-US",
    customDictionary: ["Personal"],
    sharedDictionaryHints: { space: ["Team"], workspace: ["Company"] },
  });
  await prepareTranscription();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    language: "en",
    prompt: "Personal, Team, Company",
  });
});

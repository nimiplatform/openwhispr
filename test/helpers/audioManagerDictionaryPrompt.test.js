const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

// The dictionary prompt is built by the real getCustomDictionaryPrompt /
// getWhisperPrompt from settings: personal words and snippet triggers, then the
// active workspace's space and workspace words (sharedDictionaryHints).

const OPENAI_ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";
const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";

function dictionarySettings({ personal = [], space = [], workspace = [], ...rest } = {}) {
  return {
    useLocalWhisper: false,
    allowLocalFallback: false,
    cloudTranscriptionProvider: "openai",
    customDictionary: personal,
    snippets: [],
    sharedDictionaryHints: { space, workspace },
    ...rest,
  };
}

function captureRequests(t) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_endpoint, init) => {
    requests.push({
      prompt: init.body.get("prompt"),
      keywords: init.body.getAll("keywords[]"),
    });
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ text: "transcribed text" }),
    };
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return requests;
}

// The zh-CN script bias getWhisperPrompt puts in front of the dictionary.
const ZH_CN_BIAS = "以下是简体中文。语言、学习、软件、网络。";

const teamWords = (prefix, count) =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`);

async function setUp(t, cachePrefix) {
  const loaded = await loadAudioManager(t, {
    cachePrefix,
    settingsKey: `__${cachePrefix.replace(/[^a-z]/gi, "")}Settings`,
  });
  const openAIManager = ({ model = "whisper-1", endpoint = OPENAI_ENDPOINT, language = "auto" }) =>
    loaded.createManager({
      getEffectiveSttLanguage: () => language,
      getTranscriptionModel: () => model,
      getTranscriptionEndpoint: () => endpoint,
      getAPIKey: async () => "test-key",
      getKeyterms: () => [],
      shouldStreamTranscription: () => false,
      processTranscription: async (text) => text,
      isReasoningAvailable: async () => false,
    });
  return { ...loaded, openAIManager };
}

const audioBlob = () => new Blob([new ArrayBuffer(8)], { type: "audio/webm" });

test("whisper prompt includes shared words after personal", async (t) => {
  const { setSettings, createManager } = await setUp(t, "openwhispr-dictionary-prompt-tiers-");
  setSettings(dictionarySettings({ personal: ["Piha"], workspace: ["ARR"] }));

  assert.equal(createManager().getCustomDictionaryPrompt(), "ARR, Piha");
});

test("a word in Personal and a shared list is sent once, in the personal spelling", async (t) => {
  const { setSettings, createManager } = await setUp(t, "openwhispr-dictionary-prompt-dedupe-");
  setSettings(
    dictionarySettings({
      personal: ["OpenWhispr"],
      space: ["Openwhispr", "Qdrant"],
      workspace: ["OPENWHISPR", "ARR"],
    })
  );

  assert.equal(createManager().getCustomDictionaryPrompt(), "ARR, Qdrant, OpenWhispr");
});

test("paths with no provider limit still send a long personal list whole", async (t) => {
  const { setSettings, createManager } = await setUp(
    t,
    "openwhispr-dictionary-prompt-uncapped-"
  );
  const personal = teamWords("SpecializedTerm", 100);
  const personalPrompt = personal.join(", ");
  assert.ok(personalPrompt.length > 1600, "fixture must exceed the Whisper budget");

  await t.test("personal-only is today's string", () => {
    setSettings(dictionarySettings({ personal }));
    assert.equal(createManager().getCustomDictionaryPrompt(), personalPrompt);
  });

  await t.test("shared words only fill what the personal list leaves", () => {
    setSettings(dictionarySettings({ personal, workspace: ["ARR"] }));
    assert.equal(createManager().getCustomDictionaryPrompt(), personalPrompt);

    // The Cloud API's Groq route keeps the head of an over-long prompt, so a
    // prompt that opens with shared words stays inside Groq's limit.
    setSettings(dictionarySettings({ personal: ["Piha"], workspace: teamWords("Team", 300) }));
    const prompt = createManager().getCustomDictionaryPrompt();
    assert.ok(
      prompt.length <= 550,
      `shared words stop at the decoder window, got ${prompt.length}`
    );
    assert.ok(prompt.length > 530, "the window is used, not a smaller one");
    assert.ok(prompt.endsWith(", Piha"));

    // The Cloud API's Gemini route keeps the first 100 terms, which the shared
    // words open, so they stop before the total reaches it.
    const short = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
    setSettings(dictionarySettings({ personal: short("p", 30), workspace: short("w", 300) }));
    const terms = createManager().getCustomDictionaryPrompt().split(", ");
    assert.equal(terms.length, 100);
    assert.deepEqual(terms.slice(70), short("p", 30));
  });

  await t.test("with a Chinese script bias the whole prompt stays inside Groq's limit", () => {
    setSettings(dictionarySettings({ personal: ["Piha"], workspace: teamWords("Team", 300) }));
    const manager = createManager({ getEffectiveSttLanguage: () => "zh-CN" });

    const prompt = manager.getWhisperPrompt();

    assert.ok(prompt.startsWith(`${ZH_CN_BIAS} Team0000, `));
    assert.ok(prompt.length <= 550, `bias plus dictionary must fit, got ${prompt.length}`);
    assert.ok(prompt.endsWith(", Piha"));
  });
});

test("dictionary array keeps every personal and shared word for echo checks", async (t) => {
  const { setSettings, createManager } = await setUp(t, "openwhispr-dictionary-array-");
  setSettings(dictionarySettings({ personal: ["Piha"], workspace: teamWords("Team", 500) }));

  // The echo strip still knows every shared word the prompt may have carried.
  assert.equal(createManager().getCustomDictionaryArray().length, 1 + 500);
});

test("echoes are caught with shared words in the prompt", async (t) => {
  const { setSettings, createManager } = await setUp(t, "openwhispr-dictionary-echo-shared-");
  setSettings(
    dictionarySettings({ personal: ["Piha", "Biscuit"], workspace: teamWords("Team", 300) })
  );
  const manager = createManager({ getEffectiveSttLanguage: () => "auto" });
  const prompt = manager.getCustomDictionaryPrompt();

  assert.equal(manager.isDictionaryEcho("Piha, Biscuit."), true, "an echo of the personal words");
  assert.equal(manager.isDictionaryEcho(prompt), true, "an echo of the decoder window");
  assert.equal(manager.isDictionaryEcho("Piha said the biscuit was great."), false);

  // Personal-only behaves as before: the personal list is the whole prompt.
  setSettings(dictionarySettings({ personal: ["Piha", "Biscuit"] }));
  assert.equal(manager.isDictionaryEcho("Piha, Biscuit."), true);
  assert.equal(manager.getPersonalDictionaryPrompt(), manager.getCustomDictionaryPrompt());
});

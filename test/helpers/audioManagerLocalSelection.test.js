const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

async function setup(t) {
  const loaded = await loadAudioManager(t, {
    cachePrefix: "openwhispr-local-selection-test-",
    settingsKey: "__localSelectionSettings",
    settings: {
      preferredLanguage: "zh-CN",
      chineseScriptPreference: "simplified",
      customPrompts: {},
      snippets: [],
    },
  });
  loaded.window.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    text: "  原來的文字\n",
    sessionId: "captured-session",
  });
  return loaded;
}
const config = {
  provider: "local",
  selectionEditReachable: true,
  systemPrompt: "GENERIC DICTATION PROMPT",
};

const MARKER_RE = /__OPENWHISPR_SELECTION_COMPLETE_[0-9a-f-]+/;

test("selection edits preserve the replacement through final script handling", async (t) => {
  const { createManager } = await setup(t);
  const calls = [];
  const replacement = "  繁體字 <think>literal</think>\n";
  const manager = createManager({
    voiceAgentRequested: true,
    processWithReasoningModel: async (...args) => {
      calls.push(args);
      const marker = args[3].systemPrompt.match(MARKER_RE)[0];
      return `${replacement}${marker}`;
    },
  });
  const result = await manager.processAgentCommand(
    "Keep this traditional Chinese text.",
    "",
    "Agent",
    config
  );
  assert.equal(result, replacement);
  assert.deepEqual(manager.pendingSelectionEdit, { sessionId: "captured-session" });
  assert.equal(await manager.finalizeChineseScript(result), replacement);
  const [user, , , options] = calls[0];
  assert.deepEqual(JSON.parse(user), {
    spokenInstruction: "Keep this traditional Chinese text.",
    selectedText: "  原來的文字\n",
  });
  assert.equal(options.requireCompleteOutput, true);
  assert.equal(options.maxTokens, 8192);
  assert.equal(options.contextSize, 16384);
});

test("invalid, empty and truncated selection edits fail before banking the captured session", async (t) => {
  const { createManager } = await setup(t);
  const cases = [
    [() => "unmarked replacement", "SELECTION_EDIT_INVALID_RESPONSE", "invalidResponse"],
    [(marker) => ` ${marker}`, "SELECTION_EDIT_EMPTY_RESPONSE", "emptyResponse"],
    [
      () => {
        throw Object.assign(new Error("truncated"), {
          code: "OUTPUT_TRUNCATED",
          messageKey: "hooks.audioRecording.errorDescriptions.cleanupTruncated",
        });
      },
      "OUTPUT_TRUNCATED",
      "truncatedResponse",
    ],
    [
      () => {
        throw Object.assign(new Error("unknown finish"), { code: "OUTPUT_COMPLETION_UNVERIFIED" });
      },
      "OUTPUT_COMPLETION_UNVERIFIED",
      "invalidResponse",
    ],
  ];
  for (const [respond, code, message] of cases) {
    const manager = createManager({
      processWithReasoningModel: async (_text, _model, _agent, opts) => {
        const marker = opts.systemPrompt.match(MARKER_RE)[0];
        return respond(marker);
      },
    });
    await assert.rejects(
      manager.processAgentCommand("edit", "", "Agent", config),
      (error) => {
        assert.equal(error.code, code);
        assert.equal(error.messageKey, `hooks.audioRecording.selectionEditing.${message}`);
        assert.equal(error.selectionEditFatal, true);
        return true;
      }
    );
    assert.equal(manager.pendingSelectionEdit, undefined);
    assert.equal(manager.pendingAssistantConversation, undefined);
  }
});

test("selection failures retain translated provider recovery details", async (t) => {
  const { createManager } = await setup(t);
  const cause = Object.assign(new Error("busy"), {
    code: "LOCAL_MODEL_BUSY",
    messageKey: "models.errors.localModelBusy",
    messageParams: { model: "test" },
  });
  const manager = createManager({
    processWithReasoningModel: async () => {
      throw cause;
    },
  });
  await assert.rejects(
    manager.processAgentCommand("edit", "", "Agent", config),
    (error) => {
      assert.equal(error.code, cause.code);
      assert.equal(error.messageKey, cause.messageKey);
      assert.equal(error.messageParams, cause.messageParams);
      assert.equal(error.selectionEditFatal, true);
      return true;
    }
  );
});

test("a late result after cancellation cannot bank an edit, and legitimate no-ops are allowed", async (t) => {
  const { createManager } = await setup(t);
  let cancelled = false;
  const manager = createManager({
    processWithReasoningModel: async (_text, _model, _agent, opts) => {
      cancelled = true;
      return `late${opts.systemPrompt.match(MARKER_RE)[0]}`;
    },
  });
  assert.equal(
    await manager.processAgentCommand("edit", "", "Agent", config, () => cancelled),
    "edit"
  );
  assert.equal(manager.pendingSelectionEdit, undefined);
  manager.processWithReasoningModel = async (_text, _model, _agent, opts) =>
    `  原來的文字\n${opts.systemPrompt.match(MARKER_RE)[0]}`;
  assert.equal(
    await manager.processAgentCommand("Keep it as it is", "", "Agent", config),
    "  原來的文字\n"
  );
  assert.equal(manager.pendingSelectionEdit.sessionId, "captured-session");
});

test("non-local empty and truncated failures use selection recovery and retain provider metadata", async (t) => {
  const { createManager, vite } = await setup(t);
  const { emptyOutputError, truncatedOutputError } = await vite.ssrLoadModule(
    "/services/ai/chatRequestBody.ts"
  );
  const causes = [
    [
      emptyOutputError(),
      "SELECTION_EDIT_REASONING_FAILED",
      "hooks.audioRecording.selectionEditing.emptyResponse",
    ],
    [
      truncatedOutputError(),
      "SELECTION_EDIT_REASONING_FAILED",
      "hooks.audioRecording.selectionEditing.truncatedResponse",
    ],
    [
      Object.assign(new Error("auth"), {
        code: "PROVIDER_AUTH_FAILED",
        messageKey: "providerErrors.auth",
        messageParams: { provider: "OpenAI" },
        settingsTarget: "llms",
        technicalDetails: "HTTP 401",
      }),
      "PROVIDER_AUTH_FAILED",
      "providerErrors.auth",
    ],
    [
      Object.assign(new Error("network"), {
        code: "PROVIDER_NETWORK_ERROR",
        messageKey: "providerErrors.network",
        messageParams: { provider: "OpenAI" },
        technicalDetails: "connection refused",
      }),
      "PROVIDER_NETWORK_ERROR",
      "providerErrors.network",
    ],
  ];
  for (const [cause, code, messageKey] of causes) {
    const originalKey = cause.messageKey;
    const manager = createManager({
      processWithReasoningModel: async () => {
        throw cause;
      },
    });
    await assert.rejects(
      manager.processAgentCommand("edit", "cloud-model", "Agent", {
        ...config,
        provider: "openai",
      }),
      (error) => {
        assert.equal(error.code, code);
        assert.equal(error.messageKey, messageKey);
        assert.equal(error.selectionEditFatal, true);
        assert.equal(error.cause, cause);
        for (const key of ["messageParams", "settingsTarget", "technicalDetails"])
          assert.equal(error[key], cause[key]);
        return true;
      }
    );
    assert.equal(cause.messageKey, originalKey, "ordinary cleanup's error is unchanged");
    assert.equal(manager.pendingSelectionEdit, undefined);
    assert.equal(manager.pendingAssistantConversation, undefined);
  }
});

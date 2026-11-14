const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function scenario(t, events) {
  installBrowserGlobals(t);
  const { createNimiLocalAppAIConsumptionClient } = await import("@nimiplatform/sdk/app");
  const inputs = [];
  let canceled = 0;
  const unused = async () => {
    throw new Error("Unexpected unit capability");
  };
  const ai = createNimiLocalAppAIConsumptionClient({
    text: {
      streamTurn: async (input) => {
        inputs.push(input);
        return {
          events: events(inputs.length),
          cancel: async () => {
            canceled++;
          },
        };
      },
    },
    scenario: { execute: unused },
    scenarioJobs: { submit: unused, get: unused, subscribe: unused, cancel: unused },
    artifacts: { upload: unused, read: unused },
    voiceAssets: { list: unused, delete: unused },
  });
  globalThis.__installedOpenWhisprAI = ai;
  t.after(() => {
    delete globalThis.__installedOpenWhisprAI;
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-installed-adapter-",
    noExternal: ["@nimiplatform/sdk-adapter-vercel-ai"],
    mockModules: {
      "/stores/settingsStore": "export const getSettings=()=>({});",
      "/config/prompts":
        "export const getCleanupSystemPrompt=()=>'';export const wrapCleanupTranscript=x=>x;",
      "/nimiClient":
        "export const getNimiClient=()=>({ai:globalThis.__installedOpenWhisprAI});export const prepareNimiAIWork=async()=>{};export const assertNimiBusinessAIAllowed=async()=>{};export const runNimiRequest=async()=>{throw new Error('Unexpected workflow')};",
    },
  });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  const { ToolRegistry } = await vite.ssrLoadModule("/services/tools/ToolRegistry.ts");
  t.after(() => service.destroy());
  let executed = 0;
  const registry = new ToolRegistry();
  registry.register({
    name: "read_note",
    description: "Read a note",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    execute: async () => {
      executed++;
      return { success: true, data: { id: 17, text: "保留原文" }, displayText: "保留原文" };
    },
  });
  return {
    service,
    inputs,
    tools: registry.toAISDKFormat(),
    executed: () => executed,
    canceled: () => canceled,
  };
}

test("the original assistant uses the installed adapter and waits for terminal evidence before its tool loop", async (t) => {
  const entered = deferred(),
    release = deferred();
  const carrier = { kind: "unit.continuity", version: 1, payload: [0, 127, 255] };
  const f = await scenario(t, async function* (step) {
    if (step === 1) {
      yield { type: "reasoning-continuity", sequence: "1", traceId: "unit", itemIndex: 0, carrier };
      yield {
        type: "tool-call",
        sequence: "2",
        traceId: "unit",
        itemIndex: 1,
        toolCall: { id: "note-1", name: "read_note", arguments: {} },
      };
      entered.resolve();
      await release.promise;
      yield { type: "completed", sequence: "3", traceId: "unit", finishReason: "tool-calls" };
    } else {
      yield {
        type: "delta",
        sequence: "1",
        traceId: "unit-2",
        itemIndex: 0,
        text: "保留原文，未修改。",
      };
      yield { type: "completed", sequence: "2", traceId: "unit-2", finishReason: "stop" };
    }
  });
  const chunks = [];
  const drain = (async () => {
    for await (const chunk of f.service.processTextStreamingAI(
      [{ role: "user", content: "Read note 17" }],
      { systemPrompt: "Read only; preserve the original." },
      f.tools
    ))
      chunks.push(chunk);
  })();
  await entered.promise;
  assert.equal(f.executed(), 0);
  release.resolve();
  await drain;
  assert.equal(f.executed(), 1);
  assert.equal(f.inputs.length, 2);
  assert.equal(f.inputs[0].messages[0].text, "Read only; preserve the original.");
  assert.deepEqual(
    f.inputs[1].messages.find((message) => message.role === "assistant").turnItems[0],
    { type: "output", output: { type: "reasoning-continuity", carrier } }
  );
  assert.deepEqual(
    chunks.find((chunk) => chunk.type === "tool_result" && chunk.callId === "note-1").metadata,
    { id: 17, text: "保留原文" }
  );
  assert.equal(
    chunks
      .filter((chunk) => chunk.type === "content")
      .map((chunk) => chunk.text)
      .join(""),
    "保留原文，未修改。"
  );
  assert.equal(chunks.at(-1).type, "done");
  assert.doesNotThrow(() =>
    JSON.parse(JSON.stringify(chunks.find((chunk) => chunk.type === "transcript").messages))
  );
});

test("cancellation through the installed adapter drops a late terminal and never executes its pending tool", async (t) => {
  const entered = deferred(),
    release = deferred();
  const f = await scenario(t, async function* () {
    yield {
      type: "tool-call",
      sequence: "1",
      traceId: "unit",
      itemIndex: 0,
      toolCall: { id: "late", name: "read_note", arguments: {} },
    };
    entered.resolve();
    await release.promise;
    yield { type: "completed", sequence: "2", traceId: "unit", finishReason: "tool-calls" };
  });
  const controller = new AbortController(),
    chunks = [];
  const drain = (async () => {
    for await (const chunk of f.service.processTextStreamingAI(
      [{ role: "user", content: "Read a note" }],
      { systemPrompt: "Read only", signal: controller.signal },
      f.tools
    ))
      chunks.push(chunk);
  })();
  const rejected = assert.rejects(drain);
  await entered.promise;
  controller.abort();
  release.resolve();
  await rejected;
  assert.equal(f.executed(), 0);
  assert.equal(
    chunks.some((chunk) => chunk.type === "done" || chunk.type === "transcript"),
    false
  );
  assert.ok(f.canceled() >= 1);
});

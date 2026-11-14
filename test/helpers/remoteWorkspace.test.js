const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");

async function fixture(t) {
  const { OpenWhisprWorkspaceProvider } = await import("../../src-electron/remote-provider.mjs");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ow-remote-provider-test-"));
  let identity = { accountId: "business-a", authGeneration: 1 };
  const effects = [];
  const owner = {
    getWorkspaceIdentity: () => identity,
    getWorkspaceContext: async () => ({
      ...identity,
      version: "unit",
      platform: "win32",
      policy: { success: true, managed: false },
    }),
    invokeWorkspace: async (name, args) => {
      effects.push({ name, args });
      return { id: 71, content: args[1] };
    },
  };
  const provider = new OpenWhisprWorkspaceProvider(
    {
      integration: {
        registerProvider: async () => ({ targetRef: "pc" }),
        pollProvider: () => new Promise(() => {}),
        unregisterProvider: async () => ({}),
      },
    },
    {
      directory,
      getOwner: () => owner,
      subscribeEvents: () => () => {},
      workflows: { "openwhispr.ai.detach": async () => ({ detached: false }) },
    }
  );
  await provider.options.getOwner().getWorkspaceContext();
  t.after(async () => {
    await provider.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    provider,
    directory,
    effects,
    setIdentity: (next) => {
      identity = next;
    },
  };
}
async function invoke(provider, operation, input, consumer = "verified-a") {
  return provider.dispatch(consumer, operation, input);
}
async function upload(provider, sessionId, bytes, kind = "payload", name = "payload.json") {
  const opened = await invoke(provider, "upload", {
    sessionId,
    action: "begin",
    kind,
    name,
    size: bytes.length,
  });
  for (let offset = 0; offset < bytes.length; offset += 131072)
    await invoke(provider, "upload", {
      sessionId,
      action: "append",
      id: opened.id,
      offset,
      data: bytes.subarray(offset, offset + 131072).toString("base64"),
    });
  await invoke(provider, "upload", { sessionId, action: "finish", id: opened.id });
  return opened.id;
}
async function completed(provider, sessionId, commandId) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const result = await invoke(provider, "request.read", { sessionId, commandId });
    if (result.phase !== "running") return result;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The unit business operation did not settle.");
}

test("remote uploads retain Unicode bytes, use fixed PC paths, and isolate consumers", async (t) => {
  const { provider, directory } = await fixture(t);
  const session = await invoke(provider, "workspace.open", {});
  const bytes = Buffer.from("中文音频字节🚀".repeat(30000));
  const id = await upload(provider, session.id, bytes, "audio", "访谈:今天.wav");
  const staged = provider.uploads.get(id);
  assert.equal(path.basename(staged.file), "input.wav");
  assert.ok(staged.file.startsWith(directory + path.sep));
  assert.deepEqual(await fs.readFile(staged.file), bytes);
  await assert.rejects(
    invoke(provider, "upload", { sessionId: session.id, action: "release", id }, "verified-b"),
    /Unknown workspace/
  );
  await assert.rejects(
    invoke(provider, "upload", {
      sessionId: session.id,
      action: "append",
      id,
      offset: 0,
      data: "AA==",
    }),
    /Invalid upload/
  );
});

test("large note commands run once and cannot change business-account ownership", async (t) => {
  const { provider, effects } = await fixture(t);
  const session = await invoke(provider, "workspace.open", {});
  const content = "原始笔记 霜叶6142\n".repeat(35000);
  const payloadId = await upload(
    provider,
    session.id,
    Buffer.from(JSON.stringify({ title: "Unicode note", content }))
  );
  await invoke(provider, "notes.create", {
    sessionId: session.id,
    commandId: "command-one",
    requestId: "work-one",
    payloadId,
  });
  const result = await completed(provider, session.id, "command-one");
  assert.equal(result.phase, "completed");
  assert.equal(effects.length, 1);
  assert.equal(effects[0].args[1], content);
  assert.equal(
    effects[0].args[3],
    undefined,
    "a remote plain note never receives a supplied PC path"
  );
  assert.ok(result.response.size > 128 * 1024);
  await assert.rejects(
    invoke(provider, "notes.create", {
      sessionId: session.id,
      commandId: "command-one",
      requestId: "work-one",
      payload: { title: "again", content },
    }),
    /must not be resubmitted/
  );
  const malicious = await upload(
    provider,
    session.id,
    Buffer.from(
      JSON.stringify({ id: 71, updates: { account_id: "business-b", content: "replace" } })
    )
  );
  await assert.rejects(
    invoke(provider, "notes.update", {
      sessionId: session.id,
      commandId: "command-two",
      requestId: "work-two",
      payloadId: malicious,
    }),
    /account_id/
  );
  assert.equal(effects.length, 1);
});

test("new views keep the data namespace but old-view retirement cannot close them", async (t) => {
  const { provider, effects, setIdentity } = await fixture(t);
  const session = await invoke(provider, "workspace.open", {});
  const next = await invoke(provider, "workspace.open", {});
  assert.notEqual(next.id, session.id);
  assert.equal(next.namespace, session.namespace);
  await invoke(provider, "workspace.close", { sessionId: session.id });
  await invoke(provider, "workspace.inspect", { sessionId: next.id });
  await assert.rejects(
    invoke(provider, "workspace.inspect", { sessionId: next.id }, "verified-b"),
    /Unknown workspace/
  );
  setIdentity({ accountId: "business-a", authGeneration: 2 });
  await assert.rejects(
    invoke(provider, "notes.get", {
      sessionId: next.id,
      commandId: "old",
      requestId: "old",
      payload: { id: 71 },
    }),
    /workspace ended/
  );
  assert.equal(effects.length, 0);
});

test("upload leases reclaim abandoned transfers without expiring selected or in-use audio", async (t) => {
  const { provider } = await fixture(t);
  const session = await invoke(provider, "workspace.open", {});
  const abandoned = await invoke(provider, "upload", {
    sessionId: session.id,
    action: "begin",
    kind: "audio",
    name: "partial.wav",
    size: 200,
  });
  const selected = await upload(
    provider,
    session.id,
    Buffer.from("selected"),
    "audio",
    "selected.wav"
  );
  const active = await upload(provider, session.id, Buffer.from("running"), "audio", "running.wav");
  const stale = Date.now() - 6 * 60 * 1000;
  for (const record of provider.uploads.values()) record.touched = stale;
  provider.uploads.get(active).inUse = true;
  await invoke(provider, "workspace.events", { sessionId: session.id, cursor: 0 });
  await invoke(provider, "upload", { sessionId: session.id, action: "keep", ids: [selected] });
  await provider.prune();
  assert.equal(
    provider.uploads.has(abandoned.id),
    false,
    "session polling cannot keep an abandoned upload alive"
  );
  assert.equal(
    provider.uploads.has(selected),
    true,
    "an explicitly leased selection remains usable"
  );
  assert.equal(
    provider.uploads.has(active),
    true,
    "inference owns its active input even without a viewer"
  );
  provider.uploads.get(active).inUse = false;
  await provider.prune();
  assert.equal(
    provider.uploads.has(active),
    false,
    "an abandoned input retires after the workflow releases it"
  );
});

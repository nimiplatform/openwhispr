const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("retiring one business document fences its pending response and leaves the next document independent", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "ow-view-lifetime-" });
  const { openWorkspace } = await vite.ssrLoadModule("/remote/client.ts");
  const calls = [],
    auth = new AbortController(),
    oldView = new AbortController(),
    newView = new AbortController();
  let sequence = 0,
    finishOld;
  const completed = (value) => ({
    status: "completed",
    resultJson: JSON.stringify({ ok: true, value }),
  });
  const scope = {
    signal: auth.signal,
    client: {
      integration: {
        listCatalog: async () => [
          {
            integrationId: "openwhispr.workspace.v1",
            targetRef: "pc",
            available: true,
            permittedOperations: ["workspace.open"],
          },
        ],
        invoke: async (input) => {
          const body = JSON.parse(input.inputJson);
          calls.push({ operation: input.operation, body });
          if (input.operation === "workspace.open")
            return completed({ id: `view-${++sequence}`, namespace: "a".repeat(64), context: {} });
          if (input.operation === "workspace.inspect" && body.sessionId === "view-1")
            return new Promise((resolve) => {
              finishOld = () => resolve(completed({ result: { version: "late" } }));
            });
          return completed({ result: { version: "current" } });
        },
      },
    },
  };
  const old = await openWorkspace(scope, oldView.signal),
    pending = old.inspect();
  oldView.abort(new Error("old document ended"));
  const fresh = await openWorkspace(scope, newView.signal);
  finishOld();
  await assert.rejects(pending, /old document ended/);
  await assert.rejects(
    old.execute("notes.create", { title: "late", content: "must not write" }),
    /old document ended/
  );
  await old.close();
  assert.equal(calls.filter((call) => call.operation === "notes.create").length, 0);
  assert.equal(calls.find((call) => call.operation === "workspace.close").body.sessionId, old.id);
  assert.equal((await fresh.inspect()).version, "current");
  assert.notEqual(fresh.id, old.id);
});
test("mobile export stages exact UTF-8 bytes in bounded native chunks before opening Save", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "ow-mobile-save-" });
  const { saveMobileFile } = await vite.ssrLoadModule("/remote/mobile-files.ts");
  const data = Buffer.from("真实导出文字🚀".repeat(40000)),
    parts = [];
  let saved = false,
    aborted = 0;
  const files = {
    beginExport: async (metadata) => {
      assert.equal(metadata.size, data.length);
      return { id: "transfer" };
    },
    appendExport: async (packet) => {
      const bytes = Buffer.from(packet.data, "base64");
      assert.ok(bytes.length <= 65536);
      assert.equal(
        packet.offset,
        parts.reduce((sum, part) => sum + part.length, 0)
      );
      parts.push(bytes);
      return { received: packet.offset + bytes.length };
    },
    saveExport: async () => {
      assert.deepEqual(Buffer.concat(parts), data);
      saved = true;
      return { name: "Chosen in system Save.md", bytesWritten: data.length };
    },
    abortExport: async () => {
      aborted++;
    },
  };
  async function* chunks() {
    for (let offset = 0; offset < data.length; offset += 131072)
      yield data.subarray(offset, offset + 131072);
  }
  const result = await saveMobileFile(
    files,
    { name: "原笔记.md", mimeType: "text/markdown", size: data.length },
    chunks()
  );
  assert.equal(saved, true);
  assert.equal(aborted, 1);
  assert.equal(result.name, "Chosen in system Save.md");
});
test("an incomplete mobile source never opens Save or reports a completed file", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "ow-mobile-incomplete-" });
  const { saveMobileFile } = await vite.ssrLoadModule("/remote/mobile-files.ts");
  let saved = 0,
    retired = 0;
  const files = {
    beginExport: async () => ({ id: "transfer" }),
    appendExport: async () => ({ received: 2 }),
    saveExport: async () => {
      saved++;
    },
    abortExport: async () => {
      retired++;
    },
  };
  async function* chunks() {
    yield new Uint8Array([1, 2]);
  }
  await assert.rejects(
    saveMobileFile(files, { name: "source.wav", mimeType: "audio/wav", size: 4 }, chunks()),
    /incomplete/
  );
  assert.equal(saved, 0);
  assert.equal(retired, 1);
});

test("trusted iframe data reaches the installed SDK in its owner realm without changing cancellation", async (t) => {
  installBrowserGlobals(t);
  const vm = require("node:vm");
  const { createNimiLocalAppAIConsumptionClient } = await import("@nimiplatform/sdk/app");
  const vite = await createRendererServer(t, { cachePrefix: "ow-sdk-input-realm-" });
  const { openWorkspace } = await vite.ssrLoadModule("/remote/client.ts");
  const { createWorkspaceTextAI } = await vite.ssrLoadModule("/remote/sdk-inputs.ts");
  let calls = 0,
    canceled = 0,
    uploads = 0;
  const unused = async () => {
    throw new Error("Unexpected fixture operation");
  };
  const ai = createNimiLocalAppAIConsumptionClient({
    text: {
      streamTurn: async (input) => {
        calls++;
        assert.equal(input.messages[0].text, "synthetic realm boundary");
        return {
          events: (async function* () {})(),
          cancel: async () => {
            canceled++;
          },
        };
      },
    },
    scenario: { execute: unused },
    scenarioJobs: { submit: unused, get: unused, subscribe: unused, cancel: unused },
    artifacts: {
      upload: async (input) => {
        uploads++;
        assert.deepEqual([...input.bytes], [1, 2, 3]);
        return { artifactId: "fixture-image", sizeBytes: 3, mimeType: "image/png" };
      },
      read: unused,
    },
    voiceAssets: { list: unused, delete: unused },
  });
  const view = new AbortController();
  const scope = {
    signal: new AbortController().signal,
    client: {
      ai,
      integration: {
        listCatalog: async () => [
          {
            integrationId: "openwhispr.workspace.v1",
            targetRef: "fixture-pc",
            available: true,
            permittedOperations: ["workspace.open"],
          },
        ],
        invoke: async () => ({
          status: "completed",
          resultJson: JSON.stringify({
            ok: true,
            value: { id: "view", namespace: "a".repeat(64), context: {} },
          }),
        }),
      },
    },
  };
  const binding = await openWorkspace(scope, view.signal),
    input = vm.runInNewContext('({messages:[{role:"user",text:"synthetic realm boundary"}]})');
  await assert.rejects(
    ai.text.streamTurn(input),
    (error) => error.reasonCode === "SDK_LOCAL_APP_INPUT_INVALID"
  );
  assert.equal(calls, 0);
  const normalized = createWorkspaceTextAI(binding),
    stream = await normalized.text.streamTurn(input);
  assert.equal(calls, 1);
  await stream.cancel();
  assert.equal(canceled, 1);
  const media = vm.runInNewContext('({bytes:new Uint8Array([1,2,3]),mimeType:"image/png"})');
  await normalized.artifacts.upload(media);
  assert.equal(uploads, 1);
  await assert.rejects(
    normalized.text.streamTurn(
      vm.runInNewContext(
        '({messages:[{role:"user",text:"synthetic realm boundary"}],unknown:true})'
      )
    ),
    (error) => error.reasonCode === "SDK_LOCAL_APP_INPUT_INVALID"
  );
  assert.equal(
    calls,
    1,
    "normalization preserves unsupported fields so the SDK still rejects them"
  );
  view.abort(new Error("retired view"));
  assert.throws(() => normalized.text.streamTurn(input), /retired view/);
  assert.equal(calls, 1, "old callbacks cannot reach a newer client");
});

test("workspaceStorage partitions OpenWhispr keys per namespace while preserving Nimi auth keys", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "ow-storage-partition-" });
  const { workspaceStorage } = await vite.ssrLoadModule("/remote/storage.ts");
  const backing = window.localStorage;
  backing.clear();
  backing.setItem("nimi.auth.session", "keep-me");
  const nsA = "a".repeat(64);
  const nsB = "b".repeat(64);
  const storageA = workspaceStorage(backing, nsA);
  const storageB = workspaceStorage(backing, nsB);

  storageA.setItem("uiTheme", "dark");
  storageB.setItem("uiTheme", "light");
  assert.equal(storageA.getItem("uiTheme"), "dark");
  assert.equal(storageB.getItem("uiTheme"), "light");
  assert.equal(storageA.getItem("nimi.auth.session"), "keep-me");

  storageA.clear();
  assert.equal(storageA.getItem("uiTheme"), null);
  assert.equal(storageB.getItem("uiTheme"), "light");
  assert.equal(backing.getItem("nimi.auth.session"), "keep-me");
});

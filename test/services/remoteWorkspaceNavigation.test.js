const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("navigation survives a replacement view but retired callbacks cannot change it", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "ow-navigation-view-" });
  const { createWorkspaceNavigationMemory } = await vite.ssrLoadModule("/remote/navigation.ts");
  const identity = new AbortController();
  const memory = createWorkspaceNavigationMemory(identity.signal);
  const old = new AbortController();
  const first = memory.bind({
    namespace: "workspace-a",
    context: { authGeneration: 1 },
    signal: old.signal,
  });
  first.update("personal-notes", 17);
  old.abort();
  const next = memory.bind({
    namespace: "workspace-a",
    context: { authGeneration: 1 },
    signal: new AbortController().signal,
  });
  assert.deepEqual(next.initial, { view: "personal-notes", noteId: 17 });
  first.update("home", null);
  first.clear();
  next.update("personal-notes", 18);
  assert.deepEqual(
    memory.bind({
      namespace: "workspace-a",
      context: { authGeneration: 1 },
      signal: new AbortController().signal,
    }).initial,
    { view: "personal-notes", noteId: 18 }
  );
  assert.deepEqual(first.initial, { view: "home", noteId: null });
});

test("workspace, business generation, unavailable target and identity changes clear navigation", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "ow-navigation-identity-" });
  const { createWorkspaceNavigationMemory } = await vite.ssrLoadModule("/remote/navigation.ts");
  const identity = new AbortController();
  const memory = createWorkspaceNavigationMemory(identity.signal);
  const bind = (namespace, authGeneration = 1) =>
    memory.bind({ namespace, context: { authGeneration }, signal: new AbortController().signal });
  bind("workspace-a").update("personal-notes", 17);
  const other = bind("workspace-b");
  assert.deepEqual(other.initial, { view: "home", noteId: null });
  other.update("personal-notes", 29);
  assert.deepEqual(bind("workspace-b", 2).initial, { view: "home", noteId: null });
  bind("workspace-b", 2).update("upload", null);
  memory.clear();
  assert.deepEqual(bind("workspace-b", 2).initial, { view: "home", noteId: null });
  identity.abort(new Error("identity ended"));
  assert.throws(() => bind("workspace-b", 2), /identity ended/);
});

test("restoration reads the saved locator through the new owner and fails honestly when unavailable", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "ow-navigation-read-" });
  const { createWorkspaceNavigationMemory, readNavigationNote } =
    await vite.ssrLoadModule("/remote/navigation.ts");
  const memory = createWorkspaceNavigationMemory(new AbortController().signal);
  const bind = (signal) =>
    memory.bind({ namespace: "workspace", context: { authGeneration: 1 }, signal });
  bind(new AbortController().signal).update("personal-notes", 31);
  const current = new AbortController();
  const navigation = bind(current.signal);
  const fresh = { id: 31, content: "fresh PC response, never in parent navigation memory" };
  const observed = [];
  assert.equal(
    await readNavigationNote(navigation, current.signal, async (id) => {
      observed.push(id);
      return fresh;
    }),
    fresh
  );
  assert.deepEqual(observed, [31]);
  assert.deepEqual(Object.keys(navigation.initial).sort(), ["noteId", "view"]);
  await assert.rejects(
    readNavigationNote(navigation, current.signal, async () => null),
    /no longer available/
  );
  assert.deepEqual(bind(new AbortController().signal).initial, { view: "home", noteId: null });
  const retired = new AbortController();
  bind(retired.signal).update("personal-notes", 40);
  const pendingNavigation = bind(retired.signal);
  let finish;
  const pending = readNavigationNote(
    pendingNavigation,
    retired.signal,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  retired.abort(new Error("view ended"));
  finish({ id: 40 });
  await assert.rejects(pending, /view ended/);
});

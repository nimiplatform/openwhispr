const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

function makeScope(viewKey) {
  return {
    client: {},
    features: {},
    signal: new AbortController().signal,
    viewKey,
  };
}

function makeDesktopSnapshot({
  identityStatus = "signed-in",
  runtimeStatus = "connected",
  runtimeReason,
  scope = null,
  pendingRevocation = false,
  webView = null,
} = {}) {
  return {
    identity:
      identityStatus === "signed-in"
        ? {
            status: "signed-in",
            user: { displayName: "Desktop User" },
            viewKey: "identity-1",
            signal: new AbortController().signal,
          }
        : { status: identityStatus },
    runtime:
      runtimeStatus === "connected"
        ? { status: "connected", scope }
        : { status: runtimeStatus, ...(runtimeReason ? { reason: runtimeReason } : {}) },
    busy: "none",
    issue: null,
    pendingRevocation,
    webView,
  };
}

async function loadLifecycle(t) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-nimi-shell-lifecycle-",
  });
  return vite.ssrLoadModule("/services/nimiShellLifecycle.ts");
}

test("unified viewKey prefers detail.viewKey, then snapshot.webView.viewKey, then scope.viewKey, then null", async (t) => {
  const { resolveNimiShellViewKey } = await loadLifecycle(t);
  const scope = makeScope("scope-key");
  const snapshotWithWebView = makeDesktopSnapshot({
    scope,
    webView: { viewKey: "webview-key", scope },
  });
  const desktopSnapshot = makeDesktopSnapshot({ scope, webView: null });

  assert.equal(
    resolveNimiShellViewKey({
      detailViewKey: "detail-key",
      snapshot: snapshotWithWebView,
      scope,
    }),
    "detail-key"
  );
  assert.equal(
    resolveNimiShellViewKey({
      detailViewKey: null,
      snapshot: snapshotWithWebView,
      scope,
    }),
    "webview-key"
  );
  assert.equal(
    resolveNimiShellViewKey({
      detailViewKey: null,
      snapshot: desktopSnapshot,
      scope: null,
    }),
    "scope-key"
  );
  assert.equal(
    resolveNimiShellViewKey({
      detailViewKey: null,
      snapshot: makeDesktopSnapshot({ runtimeStatus: "disconnected", webView: null }),
      scope: null,
    }),
    null
  );
});

test("Desktop webView === null is handled consistently across nimi:scope-change and nimi:state-change", async (t) => {
  const { bindNimiShellLifecycle } = await loadLifecycle(t);
  const events = new EventTarget();
  const scope1 = makeScope("connection-1");
  const shell = {
    snapshot: makeDesktopSnapshot({ identityStatus: "checking", runtimeStatus: "disconnected" }),
    scope: null,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };

  const transitions = [];
  const captureStops = [];
  const privateClears = [];
  const unbind = bindNimiShellLifecycle(shell, {
    onTransition: (tr) => transitions.push(tr),
    onStopActiveCapture: (tr) => captureStops.push(tr),
    onClearPrivateState: (tr) => privateClears.push(tr),
  });
  t.after(unbind);

  // Passive checking state stays quiet and does not clear or stop capture.
  events.dispatchEvent(new CustomEvent("nimi:state-change", { detail: { snapshot: shell.snapshot } }));
  assert.equal(transitions.at(-1).status, "checking");
  assert.equal(captureStops.length, 0);
  assert.equal(privateClears.length, 0);

  // Connected on Desktop: webView is null, runtime.scope carries viewKey.
  const connectedSnapshot = makeDesktopSnapshot({ scope: scope1, webView: null });
  shell.snapshot = connectedSnapshot;
  shell.scope = scope1;
  events.dispatchEvent(
    new CustomEvent("nimi:scope-change", {
      detail: { scope: scope1, viewKey: "connection-1", retained: false, reason: "connected" },
    })
  );
  events.dispatchEvent(
    new CustomEvent("nimi:state-change", { detail: { snapshot: connectedSnapshot } })
  );
  assert.equal(transitions.filter((tr) => tr.status === "connected").length, 1);
  assert.equal(transitions.at(-1).viewKey, "connection-1");
  assert.equal(captureStops.length, 0);
  assert.equal(privateClears.length, 0);

  // Desktop disconnect with webView === null stops active capture cleanly.
  const disconnectedSnapshot = makeDesktopSnapshot({
    identityStatus: "signed-in",
    runtimeStatus: "disconnected",
    webView: null,
  });
  shell.snapshot = disconnectedSnapshot;
  shell.scope = null;
  events.dispatchEvent(
    new CustomEvent("nimi:state-change", { detail: { snapshot: disconnectedSnapshot } })
  );
  assert.equal(transitions.at(-1).status, "disconnected");
  assert.equal(captureStops.length, 1);
  assert.equal(privateClears.length, 0);
});

test("pendingRevocation is checked before signed-out and explicit signed-out clears private state", async (t) => {
  const { classifyNimiShellTransition, bindNimiShellLifecycle } = await loadLifecycle(t);
  const revokedWhileSignedOut = makeDesktopSnapshot({
    identityStatus: "signed-out",
    runtimeStatus: "disconnected",
    runtimeReason: "signed-out",
    pendingRevocation: true,
    webView: null,
  });
  const classified = classifyNimiShellTransition({
    eventType: "state-change",
    snapshot: revokedWhileSignedOut,
    hadConnection: true,
  });
  assert.equal(classified.status, "revoked");
  assert.equal(classified.clearPrivateState, true);
  assert.equal(classified.stopActiveCapture, true);

  // Explicit signed-out without pendingRevocation clears private state & stops capture.
  const events = new EventTarget();
  const scope = makeScope("connection-2");
  const shell = {
    snapshot: makeDesktopSnapshot({ scope, webView: null }),
    scope,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  const cleared = [];
  const stopped = [];
  const unbind = bindNimiShellLifecycle(shell, {
    onClearPrivateState: (tr) => cleared.push(tr),
    onStopActiveCapture: (tr) => stopped.push(tr),
  });
  t.after(unbind);

  const signedOutSnapshot = makeDesktopSnapshot({
    identityStatus: "signed-out",
    runtimeStatus: "disconnected",
    runtimeReason: "signed-out",
    pendingRevocation: false,
    webView: null,
  });
  shell.snapshot = signedOutSnapshot;
  shell.scope = null;
  events.dispatchEvent(
    new CustomEvent("nimi:scope-change", {
      detail: { scope: null, viewKey: null, retained: false, reason: "signed-out" },
    })
  );
  events.dispatchEvent(
    new CustomEvent("nimi:state-change", { detail: { snapshot: signedOutSnapshot } })
  );
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].status, "signed-out");
  assert.equal(stopped.length, 1);
});

test("all 6 canonical revocation reason codes latch revocation and only nimi:state-change explicit signed-out clears it", async (t) => {
  const { NIMI_REVOCATION_REASON_CODES, classifyNimiShellTransition, bindNimiShellLifecycle } =
    await loadLifecycle(t);
  assert.equal(NIMI_REVOCATION_REASON_CODES.size, 6);
  for (const code of NIMI_REVOCATION_REASON_CODES) {
    const res = classifyNimiShellTransition({
      eventType: "state-change",
      snapshot: {
        ...makeDesktopSnapshot({ identityStatus: "signed-in", runtimeStatus: "disconnected", webView: null }),
        issue: { reasonCode: code, message: code },
      },
      hadConnection: true,
    });
    assert.equal(res.status, "revoked", `expected revoked for ${code}`);
    assert.equal(res.clearPrivateState, true);
    assert.equal(res.stopActiveCapture, true);
  }

  // Same-tick Desktop revocation (scope-change revoked + state-change unexpected signed-out/unavailable)
  // stays latched in "revoked" with zero duplicate clear/stop, then clears cleanly on state-change-only explicit signed-out.
  const events = new EventTarget();
  const scope = makeScope("connection-9");
  const shell = {
    snapshot: makeDesktopSnapshot({ scope, webView: null }),
    scope,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  const transitions = [];
  const cleared = [];
  const stopped = [];
  const unbind = bindNimiShellLifecycle(shell, {
    onTransition: (tr) => transitions.push(tr),
    onClearPrivateState: (tr) => cleared.push(tr),
    onStopActiveCapture: (tr) => stopped.push(tr),
  });
  t.after(unbind);

  const unexpectedSignedOutSnapshot = makeDesktopSnapshot({
    identityStatus: "signed-out",
    runtimeStatus: "unavailable",
    pendingRevocation: false,
    webView: null,
  });
  shell.snapshot = unexpectedSignedOutSnapshot;
  shell.scope = null;
  events.dispatchEvent(new CustomEvent("nimi:revoked"));
  events.dispatchEvent(
    new CustomEvent("nimi:scope-change", {
      detail: { scope: null, viewKey: null, retained: false, reason: "revoked" },
    })
  );
  events.dispatchEvent(
    new CustomEvent("nimi:state-change", { detail: { snapshot: unexpectedSignedOutSnapshot } })
  );
  assert.equal(transitions.at(-1).status, "revoked");
  assert.equal(cleared.length, 1);
  assert.equal(stopped.length, 1);

  // Follow-up disconnected snapshot without explicit signed-out stays latched in revoked.
  const disconnectedSnapshot = makeDesktopSnapshot({
    identityStatus: "signed-in",
    runtimeStatus: "disconnected",
    pendingRevocation: false,
    webView: null,
  });
  shell.snapshot = disconnectedSnapshot;
  events.dispatchEvent(
    new CustomEvent("nimi:state-change", { detail: { snapshot: disconnectedSnapshot } })
  );
  assert.equal(transitions.at(-1).status, "revoked");
  assert.equal(cleared.length, 1);

  // State-change-only explicit signed-out clears revocation latch and private state cleanly.
  const explicitSignedOutSnapshot = makeDesktopSnapshot({
    identityStatus: "signed-out",
    runtimeStatus: "disconnected",
    runtimeReason: "signed-out",
    pendingRevocation: false,
    webView: null,
  });
  shell.snapshot = explicitSignedOutSnapshot;
  events.dispatchEvent(
    new CustomEvent("nimi:state-change", { detail: { snapshot: explicitSignedOutSnapshot } })
  );
  assert.equal(transitions.at(-1).status, "signed-out");
  assert.equal(cleared.length, 2);
  assert.equal(cleared.at(-1).status, "signed-out");

  // Also test manual-disconnect -> state-change-only explicit signed-out.
  const scope2 = makeScope("connection-10");
  shell.snapshot = makeDesktopSnapshot({ scope: scope2, webView: null });
  shell.scope = scope2;
  events.dispatchEvent(
    new CustomEvent("nimi:scope-change", {
      detail: { scope: scope2, viewKey: "connection-10", retained: false, reason: "connected" },
    })
  );
  const manualDiscSnapshot = makeDesktopSnapshot({
    identityStatus: "signed-in",
    runtimeStatus: "disconnected",
    runtimeReason: "manual-disconnect",
    webView: null,
  });
  shell.snapshot = manualDiscSnapshot;
  shell.scope = null;
  events.dispatchEvent(
    new CustomEvent("nimi:scope-change", {
      detail: { scope: null, viewKey: null, retained: false, reason: "manual-disconnect" },
    })
  );
  assert.equal(transitions.at(-1).status, "disconnected");
  shell.snapshot = explicitSignedOutSnapshot;
  events.dispatchEvent(
    new CustomEvent("nimi:state-change", { detail: { snapshot: explicitSignedOutSnapshot } })
  );
  assert.equal(transitions.at(-1).status, "signed-out");
  assert.equal(cleared.length, 3);
});

test("transient disconnect with retained: true preserves user work and does not clear private state", async (t) => {
  const { bindNimiShellLifecycle } = await loadLifecycle(t);
  const events = new EventTarget();
  const scope = makeScope("connection-3");
  const shell = {
    snapshot: makeDesktopSnapshot({ scope, webView: { viewKey: "web-view-1", scope } }),
    scope,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  const transitions = [];
  const cleared = [];
  const stopped = [];
  const unbind = bindNimiShellLifecycle(shell, {
    onTransition: (tr) => transitions.push(tr),
    onClearPrivateState: (tr) => cleared.push(tr),
    onStopActiveCapture: (tr) => stopped.push(tr),
  });
  t.after(unbind);

  const recoveringSnapshot = makeDesktopSnapshot({
    identityStatus: "signed-in",
    runtimeStatus: "recovering",
    webView: { viewKey: "web-view-1", scope: null },
  });
  shell.snapshot = recoveringSnapshot;
  shell.scope = null;
  events.dispatchEvent(
    new CustomEvent("nimi:scope-change", {
      detail: {
        scope: null,
        viewKey: "web-view-1",
        retained: true,
        reason: "transient-disconnect",
      },
    })
  );
  assert.equal(transitions.at(-1).status, "transient-disconnect");
  assert.equal(transitions.at(-1).retained, true);
  assert.equal(transitions.at(-1).viewKey, "web-view-1");
  assert.equal(cleared.length, 0);
  assert.equal(stopped.length, 0);
});

test("ReasoningService aborts active Vercel AI adapter stream on explicit signed-out", async (t) => {
  installBrowserGlobals(t);
  const { createNimiLocalAppAIConsumptionClient } = await import("@nimiplatform/sdk/app");
  let canceled = 0;
  let release;
  const entered = new Promise((resolve) => {
    globalThis.__signalStreamEntered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const unused = async () => {
    throw new Error("Unexpected unit capability");
  };
  globalThis.__lifecycleStreamAI = createNimiLocalAppAIConsumptionClient({
    text: {
      streamTurn: async () => ({
        events: (async function* () {
          globalThis.__signalStreamEntered();
          await gate;
          yield { type: "delta", sequence: "1", traceId: "t1", itemIndex: 0, text: "late" };
          yield { type: "completed", sequence: "2", traceId: "t1", finishReason: "stop" };
        })(),
        cancel: async () => {
          canceled += 1;
        },
      }),
    },
    scenario: { execute: unused },
    scenarioJobs: { submit: unused, get: unused, subscribe: unused, cancel: unused },
    artifacts: { upload: unused, read: unused },
    voiceAssets: { list: unused, delete: unused },
  });
  t.after(() => {
    delete globalThis.__lifecycleStreamAI;
    delete globalThis.__signalStreamEntered;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-lifecycle-reasoning-",
    noExternal: ["@nimiplatform/sdk-adapter-vercel-ai"],
    mockModules: {
      "/stores/settingsStore": "export const getSettings = () => ({});",
      "/config/prompts":
        "export const getCleanupSystemPrompt = () => ''; export const wrapCleanupTranscript = (x) => x;",
      "/nimiClient":
        "export const getNimiClient = () => ({ ai: globalThis.__lifecycleStreamAI }); export const prepareNimiAIWork = async () => {}; export const assertNimiBusinessAIAllowed = async () => {}; export const runNimiRequest = async () => { throw new Error('unexpected'); };",
    },
  });
  const reasoning = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  const lifecycle = await vite.ssrLoadModule("/services/nimiShellLifecycle.ts");
  t.after(() => reasoning.destroy());

  const run = (async () => {
    const out = [];
    for await (const chunk of reasoning.processTextStreamingAI(
      [{ role: "user", content: "Hello" }],
      { systemPrompt: "Test" }
    )) {
      out.push(chunk);
    }
    return out;
  })();
  const rejected = assert.rejects(run);
  await entered;
  lifecycle.publishNimiShellLifecycle({
    status: "signed-out",
    scope: null,
    viewKey: null,
    retained: false,
    clearPrivateState: true,
    stopActiveCapture: true,
  });
  release();
  await rejected;
  assert.ok(canceled >= 1, "signed-out must cancel active adapter stream");
});


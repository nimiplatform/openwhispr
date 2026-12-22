const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

test("explicit light and dark override the system until auto is restored", async (t) => {
  const browser = await installHappyDom(t);
  const { createRoot } = require("react-dom/client");
  const media = new browser.EventTarget();
  media.matches = true;
  browser.matchMedia = () => media;
  globalThis.__panelTheme = "light";
  t.after(() => delete globalThis.__panelTheme);
  const vite = await createRendererServer(t, {
    mockModules: {
      "./useSettings": "export const useSettings = () => ({ theme: globalThis.__panelTheme });",
    },
  });
  const { useTheme } = await vite.ssrLoadModule("/hooks/useTheme.ts");
  const root = createRoot(document.createElement("div"));
  function Panel() {
    useTheme();
    return null;
  }
  const choose = (theme) => {
    globalThis.__panelTheme = theme;
    React.act(() => root.render(React.createElement(Panel)));
  };
  const expectTone = (tone) => {
    assert.equal(document.documentElement.dataset.nimiScheme, tone);
    assert.equal(document.documentElement.classList.contains("dark"), tone === "dark");
    assert.equal(document.body.classList.contains("dark"), tone === "dark");
  };
  try {
    choose("light");
    expectTone("light");
    choose("auto");
    expectTone("dark");
    media.matches = false;
    media.dispatchEvent(new browser.Event("change"));
    expectTone("light");
    choose("dark");
    media.dispatchEvent(new browser.Event("change"));
    expectTone("dark");
  } finally {
    React.act(() => root.unmount());
  }
});

// Render the two actual JSX controls without booting unrelated account,
// microphone and onboarding services.
function modelPill(component, slots) {
  const ts = require("typescript");
  const file = require("node:path").join(__dirname, "../../src/components", component);
  const source = ts.createSourceFile(
    file,
    require("node:fs").readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const visit = (node) => {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === "nimi-model-pill") {
      return node.getText(source);
    }
    return ts.forEachChild(node, visit);
  };
  const jsx = visit(source);
  assert.ok(jsx, component);
  const { outputText } = ts.transpileModule(jsx, { compilerOptions: { jsx: ts.JsxEmit.React } });
  return require("node:vm").runInNewContext(outputText, { React, NIMI_SLOTS: slots });
}

test("only the control panel owns the shell and both model pills target its declared slots", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { parseAppManifestV2, projectShellBootstrapFromManifest } = await import(
    "@nimiplatform/app-tools/vite"
  );
  const bootstrap = projectShellBootstrapFromManifest(
    parseAppManifestV2(fs.readFileSync(path.join(__dirname, "../../nimi.app.yaml"), "utf8")),
    { carrier: "native" }
  );
  const previousBootstrap = Object.getOwnPropertyDescriptor(
    globalThis,
    "__NIMI_APP_SHELL_BOOTSTRAP__"
  );
  globalThis.__NIMI_APP_SHELL_BOOTSTRAP__ = bootstrap;
  t.after(() => {
    if (previousBootstrap) {
      Object.defineProperty(globalThis, "__NIMI_APP_SHELL_BOOTSTRAP__", previousBootstrap);
    } else {
      delete globalThis.__NIMI_APP_SHELL_BOOTSTRAP__;
    }
  });
  const browser = await installHappyDom(t);
  for (const name of ["customElements", "CSSStyleSheet", "CustomEvent", "MutationObserver", "ShadowRoot", "Document"]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: browser[name] });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  const vite = await createRendererServer(t, {
    mockModules: {
      "/stores/policyStore": "export const usePolicyStore = {};",
      "/i18n": "export default { t: key => key };",
    },
  });
  const { initNimiDesktopShell, NIMI_AI_SLOTS } = await vite.ssrLoadModule("/services/nimiClient.ts");
  for (const suffix of ["", "?agent=true"]) {
    browser.happyDOM.setURL("http://localhost/" + suffix);
    assert.equal(initNimiDesktopShell(), null);
    assert.equal(document.querySelector("nimi-shell"), null);
  }
  browser.happyDOM.setURL("http://localhost/?panel=true");
  const appRoot = document.createElement("div");
  appRoot.id = "root";
  document.body.append(appRoot);
  const shell = initNimiDesktopShell();
  assert.equal(initNimiDesktopShell(), shell);
  assert.equal(document.querySelectorAll("nimi-shell").length, 1);
  assert.ok(document.getElementById("nimi-shell-bootstrap"));
  assert.equal(shell.parentElement, document.body);
  assert.equal(shell.contains(appRoot), false, "<nimi-shell> must be an empty sibling of #root");
  const targets = [];
  shell.openCenter = (target) => targets.push(target);
  const host = document.createElement("div");
  appRoot.append(host);
  const root = require("react-dom/client").createRoot(host);
  try {
    // Disconnected clicks open contextual guidance targeting each declared slot.
    for (const page of ["SettingsPage.tsx", "notes/NotesOnboarding.tsx"]) {
      React.act(() => root.render(modelPill(page, NIMI_AI_SLOTS)));
      host.querySelector("nimi-model-pill").shadowRoot.querySelector("button").click();
    }
    assert.deepEqual(targets, [
      {
        section: "models",
        slotId: "transcribe",
        prompt: { action: "models", slotId: "transcribe", feature: "Transcription Model" },
      },
      {
        section: "models",
        slotId: "main",
        prompt: { action: "models", slotId: "main", feature: "Writing & Notes Model" },
      },
    ]);

    // Connected clicks open the model section directly for each declared slot.
    targets.length = 0;
    const connectedScope = {
      client: {},
      features: { modelSettings: false },
      signal: new AbortController().signal,
      viewKey: "connection-1",
    };
    const connectedSnapshot = {
      identity: {
        status: "signed-in",
        user: { displayName: "User" },
        viewKey: "identity-1",
        signal: new AbortController().signal,
      },
      runtime: { status: "connected", scope: connectedScope },
      busy: "none",
      issue: null,
      pendingRevocation: false,
      revoked: false,
      view: { viewKey: connectedScope.viewKey, scope: connectedScope },
      webView: null,
    };
    shell.attachSession(
      {
        getSnapshot: () => connectedSnapshot,
        subscribe: () => () => {},
        start: async () => {},
        acceptCallback: async () => false,
        recheck: async () => {},
        connectRuntime: async () => {},
        cancelSignIn: () => {},
        disconnectRuntime: () => {},
        suspendRuntime: () => {},
        account: { kind: "desktop-owned", openOwner: async () => {} },
        dispose: () => {},
      },
      { autoStart: false }
    );
    for (const page of ["SettingsPage.tsx", "notes/NotesOnboarding.tsx"]) {
      React.act(() => root.render(modelPill(page, NIMI_AI_SLOTS)));
      host.querySelector("nimi-model-pill").shadowRoot.querySelector("button").click();
    }
    assert.deepEqual(targets, [
      { section: "models", slotId: "transcribe" },
      { section: "models", slotId: "main" },
    ]);
  } finally {
    React.act(() => root.unmount());
    shell.remove();
    appRoot.remove();
  }
});

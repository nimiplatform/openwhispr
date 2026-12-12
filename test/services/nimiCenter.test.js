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
  const shell = initNimiDesktopShell();
  assert.equal(initNimiDesktopShell(), shell);
  assert.equal(document.querySelectorAll("nimi-shell").length, 1);
  const targets = [];
  shell.openCenter = (target) => targets.push(target);
  const host = document.createElement("div");
  document.body.append(host);
  const root = require("react-dom/client").createRoot(host);
  try {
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
  }
});

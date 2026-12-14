const assert = require("node:assert/strict");
const test = require("node:test");
const { version } = require("../../package.json");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

test("Nimi manages app updates and refuses direct updater actions", async (t) => {
  installBrowserGlobals(t, {
    window: { electronAPI: { getAppVersion: async () => ({ version }) } },
  });
  const { useUpdater } = await import("../../src/hooks/useUpdater.ts");
  let updater;
  function Probe() {
    updater = useUpdater();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));

  assert.equal(updater.status.updateMode, "it_managed");
  assert.equal(updater.status.isSupported, false);
  assert.equal(updater.info, null);
  assert.equal(await updater.getAppVersion(), version);

  const expectedRefusal = {
    success: false,
    code: "UPDATES_MANAGED_BY_ORG",
    message: "Updates are managed by Nimi.",
  };
  assert.deepEqual(await updater.checkForUpdates(), expectedRefusal);
  assert.deepEqual(await updater.downloadUpdate(), expectedRefusal);
  assert.deepEqual(await updater.installUpdate(), expectedRefusal);
});

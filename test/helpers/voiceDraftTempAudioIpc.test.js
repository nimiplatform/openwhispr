const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

test("save-temp-audio stores voice drafts under disclosed app data dir, never os.tmpdir, and cleans up on delete and before-quit", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ow-voice-draft-test-"));
  const appDataDir = path.join(tempRoot, "openwhispr-data");
  fs.mkdirSync(appDataDir, { recursive: true });

  const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
  const appDataModulePath = require.resolve("../../src/helpers/appData");
  const originalLoad = Module._load;
  const handlers = new Map();
  const quitListeners = [];

  const electronStub = {
    app: {
      getPath: () => tempRoot,
      getName: () => "test",
      getVersion: () => "0.0.0",
      isPackaged: false,
      on: (event, listener) => {
        if (event === "before-quit") quitListeners.push(listener);
      },
      requestSingleInstanceLock: () => true,
    },
    ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler),
      on: () => {},
      removeHandler: () => {},
    },
    net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
    BrowserWindow: class {
      static getAllWindows() {
        return [];
      }
      static fromWebContents() {
        return null;
      }
    },
    shell: {},
    dialog: {},
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    session: { fromPartition: () => ({}) },
    clipboard: {},
    nativeImage: {},
    globalShortcut: {},
    utilityProcess: {},
    MessageChannelMain: class {},
  };

  function anything() {
    return new Proxy(function () {}, {
      get: (_target, property) => {
        if (property === Symbol.toPrimitive || property === "toString") return () => "";
        if (property === "then") return undefined;
        return anything();
      },
      apply: () => anything(),
    });
  }

  Module._load = function loadStub(request, parent, isMain) {
    if (request === "electron") return electronStub;
    if (parent?.filename === handlersModulePath && request === "./appData") {
      return { getAppDataDirectory: () => appDataDir };
    }
    if (parent?.filename === handlersModulePath && request === "./debugLogger") {
      return new Proxy({}, { get: () => () => {} });
    }
    if (request === "./metaActivation") {
      return {
        MetaActivation: class {
          constructor({ db } = {}) {
            this.db = db;
          }
          start() {}
          dispose() {
            this.db?.close?.();
          }
          shutdown() {
            this.db?.close?.();
          }
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const target = {
    _productRequests: new Map(),
    _remoteStreamPolicies: new Map(),
  };
  try {
    delete require.cache[handlersModulePath];
    delete require.cache[appDataModulePath];
    const IPCHandlers = require(handlersModulePath);
    const Ctor = IPCHandlers.default || IPCHandlers;
    Ctor.prototype.setupHandlers.call(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    );

    const saveHandler = handlers.get("save-temp-audio");
    const deleteHandler = handlers.get("delete-temp-audio");
    assert.equal(typeof saveHandler, "function");
    assert.equal(typeof deleteHandler, "function");

    const saved = await saveHandler({}, Buffer.from("voice-draft-bytes"));
    assert.equal(saved.success, true);
    const expectedDir = path.resolve(appDataDir, "voice-drafts");
    assert.equal(path.dirname(path.resolve(saved.path)), expectedDir);
    assert.ok(path.basename(saved.path).startsWith("ow-voice-draft-"));
    assert.equal(fs.readFileSync(saved.path, "utf8"), "voice-draft-bytes");

    // Reject deletions targeting os.tmpdir() or parent directory traversal
    const tmpDecoy = path.join(os.tmpdir(), "ow-voice-draft-decoy.webm");
    assert.equal((await deleteHandler({}, tmpDecoy)).success, false);
    assert.equal(
      (await deleteHandler({}, path.join(expectedDir, "..", "ow-voice-draft-escape.webm"))).success,
      false
    );
    assert.equal(fs.existsSync(saved.path), true);

    // Legitimate delete removes the draft file
    assert.equal((await deleteHandler({}, saved.path)).success, true);
    assert.equal(fs.existsSync(saved.path), false);

    // Remaining draft files are swept on before-quit
    const orphan = await saveHandler({}, Buffer.from("orphan-draft"));
    assert.equal(fs.existsSync(orphan.path), true);
    assert.ok(quitListeners.length >= 1);
    for (const listener of quitListeners) listener();
    assert.equal(fs.existsSync(orphan.path), false);
  } finally {
    target.metaActivation?.dispose?.();
    target.metaActivation?.shutdown?.();
    target.productEvents?.dispose?.();
    Module._load = originalLoad;
    delete require.cache[handlersModulePath];
    delete require.cache[appDataModulePath];
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

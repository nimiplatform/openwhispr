import { app, ipcMain, protocol, session, webContents } from "electron";
import { configureNimiElectronAppHostProfile } from "@nimiplatform/kit/shell/electron/host-profile";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { OpenWhisprWorkspaceProvider } from "./remote-provider.mjs";

try {
  configureNimiElectronAppHostProfile(app);
} catch (error) {
  process.stderr.write(`[nimi-app-host-profile] ${error.message}\n`);
  app.exit(78);
  throw error;
}

const {
  registerNimiElectronAppAssetProtocolScheme,
  registerNimiElectronAppBridge,
  createNimiElectronAppExitController,
} = await import("@nimiplatform/kit/shell/electron/main");
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const diagnose = (phase, details = {}) => {
  if (!process.argv.some(value => value.startsWith("--nimi-dev-renderer-url="))) return;
  try { appendFileSync(path.join(root, ".nimi/local/openwhispr-host-session.log"), JSON.stringify({ phase, pid: process.pid, elapsedMs: Math.round(process.uptime() * 1000), ...details }) + "\n"); } catch {}
};
require("../src/helpers/nimiHostWarnings.js").captureNimiHostWarnings({ warn: (message, details) => diagnose(message, details) });
const nativeAppIconPath = path.join(
  root,
  "assets",
  "native",
  process.platform === "win32"
    ? "windows.ico"
    : process.platform === "darwin"
      ? "macos.png"
      : "app.png"
);
// The business UI owns its windows; apply the same platform asset to each one.
app.on("browser-window-created", (_event, window) => {
  if (process.platform !== "darwin") window.setIcon(nativeAppIconPath);
});
const nimiAI = require("../src/helpers/nimiAI.js");
const { subscribeWorkspaceEvents } = require("../src/helpers/windowBroadcast.js");
let workspaceProvider;
let workspaceGeneration = 0;
let workspaceTail = Promise.resolve();
function replaceWorkspaceProvider(services) {
  const generation = ++workspaceGeneration;
  workspaceTail = workspaceTail
    .catch(() => {})
    .then(async () => {
      await workspaceProvider?.close();
      workspaceProvider = undefined;
      if (!services || generation !== workspaceGeneration) return;
      workspaceProvider = new OpenWhisprWorkspaceProvider(services, {
      diagnose,
        getOwner: () => business.default.getRemoteWorkspaceOwner(),
        workflows: nimiAI.workspaceCommands,
        subscribeEvents: subscribeWorkspaceEvents,
        exports: require("../src/helpers/workspaceExports.js"),
        media: require("../src/helpers/workspaceMedia.js"),
        downloadAudio: require("../src/helpers/urlAudioDownloader.js").download,
        createMeetings: (options) =>
          new (require("../src/helpers/remoteMeeting.js").RemoteMeetingController)({
            ...options,
            openWork: nimiAI.openMeetingWorkForRequester,
          }),
        directory: path.join(
          require("../src/helpers/safeTempDir.js").getSafeTempDir(),
          `ow-remote-${randomUUID()}`
        ),
      });
    });
}
const developmentUrl = process.argv.find((value) => value.startsWith("--nimi-dev-renderer-url="));
const rendererUrl = developmentUrl
  ? developmentUrl.slice("--nimi-dev-renderer-url=".length).replace(/\/$/, "") + "/"
  : pathToFileURL(path.join(root, "src/dist/index.html")).href;
if (developmentUrl) {
  const parsed = new URL(rendererUrl);
  if (
    parsed.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
    !parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/"
  ) {
    throw new Error("OpenWhispr requires an exact loopback development renderer URL.");
  }
  process.env.NODE_ENV = "development";
  process.env.OPENWHISPR_DEV_SERVER_PORT = new URL(rendererUrl).port;
}

registerNimiElectronAppAssetProtocolScheme(protocol);
app.whenReady().then(() => {
  if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(nativeAppIconPath);
  const bridge = registerNimiElectronAppBridge({
    appId: "ai.nimi.openwhispr",
    allowedRendererUrls: [
      rendererUrl,
      ...["panel", "meeting-notification", "agent", "agent-dictation-pill", "permission-guide"].map(
        (name) => `${rendererUrl}?${name}=true`
      ),
    ],
    assetMediaPlatform: { protocol, webRequest: session.defaultSession.webRequest, webContents },
    ipcMain,
    appCommandHandlers: nimiAI.commandHandlers,
    onSessionReady: (services) => {
      diagnose("session-ready");
      nimiAI.bindServices(services);
      replaceWorkspaceProvider(services);
    },
    onSessionInvalidated: () => {
      diagnose("session-invalidated");
      nimiAI.invalidate();
      replaceWorkspaceProvider(undefined);
      business.default.resetNimiSessionWindows();
    },
  });
  nimiAI.configureSessionPreparation((signal) => bridge.prepareSession(signal));
  nimiAI.bindServices(bridge.services);
  app.on("before-quit", () => {
    nimiAI.configureSessionPreparation(undefined);
    nimiAI.invalidate();
    replaceWorkspaceProvider(undefined);
    bridge.unregister();
  });
});

const business = await import("../main.js");
business.default.configureNimiExitController(createNimiElectronAppExitController(app));

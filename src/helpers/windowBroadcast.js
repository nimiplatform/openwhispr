const { BrowserWindow } = require("electron");
const workspaceObservers = new Set();

function broadcastToWindows(channel, data) {
  const windows = BrowserWindow.getAllWindows();
  windows.forEach((win) => {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, data);
    }
  });
  for (const observer of workspaceObservers) observer(channel, data);
}

function subscribeWorkspaceEvents(observer) {
  workspaceObservers.add(observer);
  return () => workspaceObservers.delete(observer);
}

module.exports = { broadcastToWindows, subscribeWorkspaceEvents };

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("atlasDesktop", {
  isDesktopApp: true,
  platform: process.platform,
  getVersion: () => ipcRenderer.invoke("atlas:get-version"),
  syncCalendarNow: () => ipcRenderer.invoke("atlas:sync-calendar-now"),
  openDataFolder: () => ipcRenderer.invoke("atlas:open-data-folder"),
  focusWindow: () => ipcRenderer.invoke("atlas:focus-window"),
});

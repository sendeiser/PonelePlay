/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("poneleplayDesktop", {
  isDesktop: true,
  platform: process.platform,
  enterTrayMode: () => ipcRenderer.send("poneleplay:enter-tray"),
  quitApp: () => ipcRenderer.send("poneleplay:quit"),
});

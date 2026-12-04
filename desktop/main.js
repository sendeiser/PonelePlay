/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const lifecycle = require("./lib/lifecycle");

const {
  resolveAppServerRoot,
  buildLocalServerSpawnSpec,
  parsePortFromServerLog,
  waitForLocalServerReady,
  terminateChildProcess,
  createTrayMenuTemplate,
} = lifecycle;

// Embedded 16x16 minimal PNG fallback icon so Tray works even without external icon assets
const FALLBACK_TRAY_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWUlEQVR42mNgGGjACMWMUEwQ/P9/kAAjAwMDAwMTAwMDk2IQP1DAgImBgYGBmYGBgYGBgZGBgYGBgYGBgYGRgeE/AwMDE5BgYGD4z8DAwMQw0AADAK6mCxG+2J1DAAAAAElFTkSuQmCC";

function bootDesktopShell() {
  const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain } = require("electron");

  let mainWindow = null;
  let tray = null;
  let serverChild = null;
  let discoveredPort = null;
  let serverUrl = null;
  let isQuitting = false;

  const gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
    return;
  }

  function enterTrayMode() {
    // Destroy BrowserWindow completely to free Chromium renderer memory while keeping local-server alive
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    mainWindow = null;
  }

  function createOrRestoreWindow() {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
      return mainWindow;
    }

    mainWindow = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 960,
      minHeight: 640,
      title: "PonelePlay Local",
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    mainWindow.once("ready-to-show", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
      }
    });

    mainWindow.on("close", (event) => {
      if (!isQuitting) {
        event.preventDefault();
        enterTrayMode();
      }
    });

    mainWindow.on("closed", () => {
      mainWindow = null;
    });

    if (serverUrl) {
      void mainWindow.loadURL(serverUrl);
    }

    return mainWindow;
  }

  async function quitCompletely() {
    if (isQuitting) return;
    isQuitting = true;

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
      mainWindow = null;
    }

    if (tray && !tray.isDestroyed()) {
      tray.destroy();
      tray = null;
    }

    await terminateChildProcess(serverChild);
    serverChild = null;
    app.quit();
  }

  function createTray() {
    const icon = nativeImage.createFromDataURL(FALLBACK_TRAY_ICON_DATA_URL);
    tray = new Tray(icon);
    tray.setToolTip("PonelePlay Local — Servidor activo en segundo plano");

    const menu = Menu.buildFromTemplate(
      createTrayMenuTemplate({
        onOpen: () => createOrRestoreWindow(),
        onMinimizeToTray: () => enterTrayMode(),
        onQuit: () => void quitCompletely(),
      }),
    );
    tray.setContextMenu(menu);

    tray.on("double-click", () => {
      createOrRestoreWindow();
    });
  }

  function spawnLocalServer() {
    const dataDir = app.getPath("userData");
    const serverRoot = resolveAppServerRoot({
      desktopDir: __dirname,
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged,
    });

    const spec = buildLocalServerSpawnSpec({
      execPath: process.execPath,
      serverRoot,
      dataDir,
      baseEnv: process.env,
      nodeEnv: app.isPackaged ? "production" : process.env.NODE_ENV || "production",
    });

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const onStdoutLine = (chunk) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parsedPort = parsePortFromServerLog(line);
        if (parsedPort) {
          discoveredPort = parsedPort;
        }
        console.log(line);
      }
    };

    child.stdout?.on("data", onStdoutLine);
    child.stderr?.on("data", (chunk) => {
      console.error(chunk.toString("utf8"));
    });

    child.once("exit", (code) => {
      serverChild = null;
      if (!isQuitting) {
        console.error(`[PonelePlay Desktop] Local server exited unexpectedly (code ${code})`);
      }
    });

    return child;
  }

  app.on("second-instance", () => {
    createOrRestoreWindow();
  });

  app.on("window-all-closed", (event) => {
    // Stay alive in System Tray while serverChild runs unless explicitly quitting
    if (!isQuitting) {
      event.preventDefault();
    }
  });

  app.on("before-quit", (event) => {
    if (!isQuitting && serverChild) {
      event.preventDefault();
      void quitCompletely();
    }
  });

  ipcMain.on("poneleplay:enter-tray", () => enterTrayMode());
  ipcMain.on("poneleplay:quit", () => void quitCompletely());

  app.whenReady().then(async () => {
    createTray();
    serverChild = spawnLocalServer();

    try {
      const ready = await waitForLocalServerReady({
        getDiscoveredPort: () => discoveredPort,
        timeoutMs: 25000,
        intervalMs: 200,
      });
      serverUrl = ready.url;
      createOrRestoreWindow();
    } catch (error) {
      console.error("[PonelePlay Desktop] Failed waiting for local server:", error);
      await quitCompletely();
    }
  });
}

if (process.versions && process.versions.electron) {
  bootDesktopShell();
}

module.exports = {
  ...lifecycle,
  bootDesktopShell,
};

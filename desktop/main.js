/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const lifecycle = require("./lib/lifecycle");
const eqBridge = require("./lib/eq-bridge");

const {
  resolveAppServerRoot,
  buildLocalServerSpawnSpec,
  parsePortFromServerLog,
  waitForLocalServerReady,
  terminateChildProcess,
  createTrayMenuTemplate,
  createWindowLifecycleController,
  isBlockedCloudUrl,
  installLocalOnlyNetworkGuard,
} = lifecycle;

const {
  DEFAULT_EQ_CONFIG,
  sanitizeDesktopEqConfig,
  isYoutubeFrameUrl,
  buildYoutubeFrameEqScript,
} = eqBridge;

// Embedded 16x16 minimal PNG fallback icon so Tray works even without external icon assets
const FALLBACK_TRAY_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWUlEQVR42mNgGGjACMWMUEwQ/P9/kAAjAwMDAwMTAwMDk2IQP1DAgImBgYGBmYGBgYGBgZGBgYGBgYGBgYGRgeE/AwMDE5BgYGD4z8DAwMQw0AADAK6mCxG+2J1DAAAAAElFTkSuQmCC";

function bootDesktopShell() {
  const {
    app,
    BrowserWindow,
    Tray,
    Menu,
    nativeImage,
    ipcMain,
    session,
    webFrameMain,
  } = require("electron");

  if (app.commandLine && typeof app.commandLine.appendSwitch === "function") {
    app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
  }

  let mainWindow = null;
  let tray = null;
  let serverChild = null;
  let discoveredPort = null;
  let serverExitInfo = null;
  let currentEqConfig = { ...DEFAULT_EQ_CONFIG };

  function applyEqToWebContents(webContents, eqConfig) {
    if (!webContents || webContents.isDestroyed()) return;
    const frames = webContents.mainFrame?.framesInSubtree;
    if (!Array.isArray(frames)) return;
    const script = buildYoutubeFrameEqScript(eqConfig);
    for (const frame of frames) {
      if (frame && isYoutubeFrameUrl(frame.url)) {
        void frame.executeJavaScript(script, true).catch(() => {});
      }
    }
  }

  const gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
    return;
  }

  function destroyMainWindow() {
    // Destroy BrowserWindow completely to free Chromium renderer memory while keeping local-server alive
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    mainWindow = null;
  }

  const windowController = createWindowLifecycleController({
    createWindow: ({ url, onClose, onClosed }) => {
      const win = new BrowserWindow({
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
          backgroundThrottling: false,
        },
      });

      mainWindow = win;

      win.once("ready-to-show", () => {
        if (!win.isDestroyed()) {
          win.show();
        }
      });

      win.webContents.on("will-navigate", (event, targetUrl) => {
        if (isBlockedCloudUrl(targetUrl)) {
          event.preventDefault();
        }
      });

      win.webContents.setWindowOpenHandler(({ url: targetUrl }) =>
        isBlockedCloudUrl(targetUrl)
          ? { action: "deny" }
          : {
              action: "allow",
              overrideBrowserWindowOptions: {
                webPreferences: {
                  backgroundThrottling: false,
                },
              },
            },
      );

      win.on("close", onClose);
      win.on("closed", () => {
        if (mainWindow === win) {
          mainWindow = null;
        }
        onClosed();
      });

      void win.loadURL(url);
      return win;
    },
    destroyWindow: () => destroyMainWindow(),
  });

  function enterTrayMode() {
    windowController.enterTrayMode();
  }

  function createOrRestoreWindow() {
    return windowController.createOrRestoreWindow();
  }

  async function quitCompletely() {
    if (windowController.getState().isQuitting) return;
    windowController.beginQuit();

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

    serverExitInfo = null;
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

    child.once("exit", (code, signal) => {
      serverExitInfo = { code, signal };
      serverChild = null;
      if (!windowController.getState().isQuitting) {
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
    if (!windowController.getState().isQuitting) {
      event.preventDefault();
    }
  });

  app.on("before-quit", (event) => {
    if (!windowController.getState().isQuitting && serverChild) {
      event.preventDefault();
      void quitCompletely();
    }
  });

  ipcMain.on("poneleplay:enter-tray", () => enterTrayMode());
  ipcMain.on("poneleplay:quit", () => void quitCompletely());
  ipcMain.on("poneleplay:eq-config", (_ev, rawConfig) => {
    currentEqConfig = sanitizeDesktopEqConfig(rawConfig);
    for (const win of BrowserWindow.getAllWindows()) {
      applyEqToWebContents(win.webContents, currentEqConfig);
    }
  });

  app.on("web-contents-created", (_ev, contents) => {
    contents.on("did-frame-finish-load", (_e, isMainFrame, frameProcessId, frameRoutingId) => {
      if (isMainFrame || !webFrameMain) return;
      const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
      if (frame && isYoutubeFrameUrl(frame.url)) {
        void frame.executeJavaScript(buildYoutubeFrameEqScript(currentEqConfig), true).catch(() => {});
      }
    });
  });

  app.whenReady().then(async () => {
    installLocalOnlyNetworkGuard(session.defaultSession);
    createTray();
    serverChild = spawnLocalServer();

    try {
      const ready = await waitForLocalServerReady({
        child: serverChild,
        getDiscoveredPort: () => discoveredPort,
        shouldAbort: () =>
          serverExitInfo
            ? new Error(
                `PonelePlay local server exited prematurely (code=${serverExitInfo.code ?? "null"}, signal=${serverExitInfo.signal ?? "none"})`,
              )
            : null,
        timeoutMs: 25000,
        intervalMs: 200,
      });
      windowController.setServerReady(`${ready.url}/panel/login`);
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
  ...eqBridge,
  bootDesktopShell,
};

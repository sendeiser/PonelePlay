/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_PORTS = Array.from({ length: 11 }, (_, idx) => 3000 + idx);

/**
 * Builds the environment variables passed to `server/local-server.mjs` when
 * spawned from Electron via `ELECTRON_RUN_AS_NODE=1`.
 */
function buildLocalServerEnv(baseEnv = process.env, dataDir, options = {}) {
  if (!dataDir || typeof dataDir !== "string") {
    throw new Error("dataDir is required to build local server environment");
  }

  const env = {
    ...baseEnv,
    ELECTRON_RUN_AS_NODE: "1",
    PONELEPLAY_RUNTIME: "local",
    NEXT_PUBLIC_PONELEPLAY_RUNTIME: "local",
    PONELEPLAY_DATA_DIR: dataDir,
    NODE_ENV: options.nodeEnv || "production",
  };

  if (options.standaloneDir) {
    env.PONELEPLAY_STANDALONE_DIR = options.standaloneDir;
  }

  if (options.port !== undefined && options.port !== null) {
    env.PORT = String(options.port);
  }

  return env;
}

/**
 * Resolves the root directory containing `server/local-server.mjs` and the
 * prepared Next.js standalone bundle (when packaged or prepared locally).
 */
function resolveAppServerRoot(options = {}) {
  const desktopDir = options.desktopDir || path.resolve(__dirname, "..");
  const resourcesPath = options.resourcesPath || process.resourcesPath;
  const isPackaged = Boolean(options.isPackaged);

  if (isPackaged && resourcesPath) {
    const packagedServerDir = path.join(resourcesPath, "app-server");
    if (fs.existsSync(path.join(packagedServerDir, "server", "local-server.mjs"))) {
      return packagedServerDir;
    }
  }

  const localPreparedDir = path.join(desktopDir, "resources", "app-server");
  if (fs.existsSync(path.join(localPreparedDir, "server", "local-server.mjs"))) {
    return localPreparedDir;
  }

  return path.resolve(desktopDir, "..");
}

/**
 * Returns true when the given Node.js version requires `--experimental-sqlite`
 * to import the built-in `node:sqlite` module (e.g. Electron 35's Node 22.14.x).
 */
function needsExperimentalSqliteFlag(nodeVersion = process.versions?.node) {
  if (typeof nodeVersion !== "string" || !nodeVersion.trim()) {
    return false;
  }
  const parts = nodeVersion.trim().replace(/^v/i, "").split(".");
  const major = Number(parts[0]);
  const minor = Number(parts[1] ?? 0);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return false;
  }
  return (major === 22 && minor < 18) || (major === 23 && minor < 4);
}

/**
 * Builds the `child_process.spawn` specification for the local server child.
 */
function buildLocalServerSpawnSpec({
  execPath = process.execPath,
  serverRoot,
  dataDir,
  baseEnv = process.env,
  port,
  nodeEnv,
  nodeVersion = process.versions?.node,
}) {
  const entryScript = path.join(serverRoot, "server", "local-server.mjs");
  const args = [];
  if (needsExperimentalSqliteFlag(nodeVersion)) {
    args.push("--experimental-sqlite");
  }
  args.push(entryScript, `--data-dir=${dataDir}`);
  if (port !== undefined && port !== null) {
    args.push(`--port=${port}`);
  }

  const hasStandaloneFiles =
    fs.existsSync(path.join(serverRoot, "server.js")) ||
    fs.existsSync(path.join(serverRoot, ".next", "required-server-files.json"));

  return {
    command: execPath,
    args,
    cwd: serverRoot,
    env: buildLocalServerEnv(baseEnv, dataDir, {
      standaloneDir: hasStandaloneFiles ? serverRoot : undefined,
      port,
      nodeEnv,
    }),
  };
}

/**
 * Extracts the listening port from `[PonelePlay Local] Ready on ... (port N)`.
 */
function parsePortFromServerLog(line) {
  if (typeof line !== "string") return null;
  const match = /\(port\s+(\d{1,5})\)/i.exec(line);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * Probes `http://127.0.0.1:<port>/api/local/runtime-info` and returns the
 * parsed payload when the local server is ready.
 */
async function probeRuntimeInfo(port, host = "127.0.0.1", fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is required to probe runtime-info");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  try {
    const res = await fetchImpl(`http://${host}:${port}/api/local/runtime-info`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (data && data.ok === true && data.runtime === "local") {
      return data;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Polls `/api/local/runtime-info` on the discovered port (or default `3000..3010`)
 * until the local server responds as ready, aborts immediately if the child exits
 * prematurely or `shouldAbort()` returns truthy, or throws when `timeoutMs` expires.
 */
async function waitForLocalServerReady(options = {}) {
  const host = options.host || "127.0.0.1";
  const ports = Array.isArray(options.ports) && options.ports.length > 0
    ? options.ports
    : DEFAULT_PORTS;
  const timeoutMs = options.timeoutMs ?? 20000;
  const intervalMs = options.intervalMs ?? 200;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const getDiscoveredPort = options.getDiscoveredPort;
  const shouldAbort = options.shouldAbort;
  const child = options.child;
  const deadline = Date.now() + timeoutMs;

  let childExitError = null;
  let wakeEarly = null;

  const toAbortError = (reason) => {
    if (reason instanceof Error) return reason;
    return new Error(
      typeof reason === "string" && reason.trim()
        ? reason
        : "Aborted waiting for PonelePlay local server",
    );
  };

  const onChildExit = (code, signal) => {
    childExitError = new Error(
      `PonelePlay local server exited prematurely (code=${code ?? "null"}, signal=${signal ?? "none"})`,
    );
    if (typeof wakeEarly === "function") {
      const wake = wakeEarly;
      wakeEarly = null;
      wake();
    }
  };

  if (child && typeof child.once === "function") {
    if (child.exitCode !== null && child.exitCode !== undefined) {
      onChildExit(child.exitCode, null);
    } else {
      child.once("exit", onChildExit);
    }
  }

  const checkAbort = () => {
    if (childExitError) {
      throw childExitError;
    }
    if (typeof shouldAbort === "function") {
      const reason = shouldAbort();
      if (reason) {
        throw toAbortError(reason);
      }
    }
  };

  try {
    while (Date.now() <= deadline) {
      checkAbort();

      const discovered = typeof getDiscoveredPort === "function" ? getDiscoveredPort() : null;
      const candidates = discovered
        ? [discovered, ...ports.filter((p) => p !== discovered)]
        : ports;

      for (const port of candidates) {
        checkAbort();
        const info = await probeRuntimeInfo(port, host, fetchImpl);
        if (info) {
          const activePort = Number(info.port) || port;
          return {
            port: activePort,
            url: `http://${host}:${activePort}`,
            info,
          };
        }
      }

      checkAbort();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakeEarly = null;
          resolve();
        }, intervalMs);
        wakeEarly = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }

    throw new Error(`Timed out waiting for PonelePlay local server after ${timeoutMs}ms`);
  } finally {
    wakeEarly = null;
    if (child && typeof child.removeListener === "function") {
      child.removeListener("exit", onChildExit);
    }
  }
}

/**
 * Gracefully terminates the child server with SIGTERM and falls back to SIGKILL
 * if the child has not exited within `graceMs`.
 */
async function terminateChildProcess(child, options = {}) {
  if (!child || child.killed || child.exitCode !== null) {
    return;
  }

  const graceMs = options.graceMs ?? 2500;

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      child.removeListener("exit", onExit);
      resolve();
    };

    const onExit = () => finish();
    child.once("exit", onExit);

    const killTimer = setTimeout(() => {
      try {
        if (!child.killed && child.exitCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // Ignore kill errors on already-exited processes
      }
      finish();
    }, graceMs);

    if (typeof killTimer.unref === "function") {
      killTimer.unref();
    }

    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

/**
 * Builds the Electron Tray context menu template with Spanish UX labels for
 * opening the UI, entering low-RAM tray mode, and quitting cleanly.
 */
function createTrayMenuTemplate({ onOpen, onMinimizeToTray, onQuit }) {
  return [
    {
      label: "Abrir PonelePlay",
      click: () => {
        if (typeof onOpen === "function") onOpen();
      },
    },
    {
      label: "Modo Bandeja (Ocultar UI — máx. ahorro RAM)",
      click: () => {
        if (typeof onMinimizeToTray === "function") onMinimizeToTray();
      },
    },
    { type: "separator" },
    {
      label: "Salir por completo",
      click: () => {
        if (typeof onQuit === "function") onQuit();
      },
    },
  ];
}

/**
 * Coordinates lazy BrowserWindow creation/restoration around asynchronous
 * local-server readiness so early tray clicks or second-instance launches
 * never leave an unloaded blank window.
 */
function createWindowLifecycleController({ createWindow, destroyWindow }) {
  if (typeof createWindow !== "function") {
    throw new Error("createWindow callback is required");
  }

  const disposeWindow =
    typeof destroyWindow === "function"
      ? destroyWindow
      : (win) => {
          if (win && !win.isDestroyed()) {
            win.destroy();
          }
        };

  let activeWindow = null;
  let serverUrl = null;
  let loadedUrl = null;
  let pendingShowWindow = false;
  let isQuitting = false;

  function enterTrayMode() {
    pendingShowWindow = false;
    loadedUrl = null;
    const win = activeWindow;
    activeWindow = null;
    disposeWindow(win);
  }

  function createOrRestoreWindow() {
    if (isQuitting) {
      return null;
    }

    if (!serverUrl) {
      pendingShowWindow = true;
      return null;
    }

    if (activeWindow && !activeWindow.isDestroyed()) {
      if (loadedUrl !== serverUrl) {
        loadedUrl = serverUrl;
        void activeWindow.loadURL(serverUrl);
      }
      if (activeWindow.isMinimized()) {
        activeWindow.restore();
      }
      activeWindow.show();
      activeWindow.focus();
      return activeWindow;
    }

    pendingShowWindow = false;
    loadedUrl = serverUrl;
    activeWindow = createWindow({
      url: serverUrl,
      onClose: (event) => {
        if (!isQuitting) {
          event.preventDefault();
          enterTrayMode();
        }
      },
      onClosed: () => {
        activeWindow = null;
        loadedUrl = null;
      },
    });

    return activeWindow;
  }

  function setServerReady(url) {
    serverUrl = url;
    if (pendingShowWindow || !activeWindow || activeWindow.isDestroyed()) {
      pendingShowWindow = false;
      return createOrRestoreWindow();
    }
    if (loadedUrl !== serverUrl) {
      loadedUrl = serverUrl;
      void activeWindow.loadURL(serverUrl);
      activeWindow.show();
      activeWindow.focus();
    }
    return activeWindow;
  }

  function beginQuit() {
    isQuitting = true;
    pendingShowWindow = false;
    loadedUrl = null;
    const win = activeWindow;
    activeWindow = null;
    disposeWindow(win);
  }

  return {
    createOrRestoreWindow,
    enterTrayMode,
    setServerReady,
    beginQuit,
    getState: () => ({
      hasWindow: Boolean(activeWindow && !activeWindow.isDestroyed()),
      serverUrl,
      loadedUrl,
      pendingShowWindow,
      isQuitting,
    }),
  };
}

module.exports = {
  DEFAULT_PORTS,
  needsExperimentalSqliteFlag,
  buildLocalServerEnv,
  resolveAppServerRoot,
  buildLocalServerSpawnSpec,
  parsePortFromServerLog,
  probeRuntimeInfo,
  waitForLocalServerReady,
  terminateChildProcess,
  createTrayMenuTemplate,
  createWindowLifecycleController,
};

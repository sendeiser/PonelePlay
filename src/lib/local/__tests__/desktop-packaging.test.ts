// @vitest-environment node
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const WORKSPACE_ROOT = path.resolve(__dirname, "../../../..");
const require = createRequire(import.meta.url);

describe("Task 9: Electron desktop shell, standalone prep, and NSIS packaging", () => {
  const savedStandaloneEnv = process.env.NEXT_OUTPUT_STANDALONE;
  const savedPoneleStandaloneDir = process.env.PONELEPLAY_STANDALONE_DIR;
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (savedStandaloneEnv === undefined) {
      delete process.env.NEXT_OUTPUT_STANDALONE;
    } else {
      process.env.NEXT_OUTPUT_STANDALONE = savedStandaloneEnv;
    }
    if (savedPoneleStandaloneDir === undefined) {
      delete process.env.PONELEPLAY_STANDALONE_DIR;
    } else {
      process.env.PONELEPLAY_STANDALONE_DIR = savedPoneleStandaloneDir;
    }

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("next.config.ts conditional standalone output", () => {
    it("exports output: undefined when NEXT_OUTPUT_STANDALONE is not true (cloud/Vercel mode)", async () => {
      delete process.env.NEXT_OUTPUT_STANDALONE;
      const mod = await import(
        `${pathToFileURL(path.join(WORKSPACE_ROOT, "next.config.ts")).href}?t=${Date.now()}-cloud`
      );
      expect(mod.default.output).toBeUndefined();
      expect(mod.default.poweredByHeader).toBe(false);
      expect(typeof mod.default.headers).toBe("function");
    }, 15_000);

    it("exports output: 'standalone' when NEXT_OUTPUT_STANDALONE=true", async () => {
      process.env.NEXT_OUTPUT_STANDALONE = "true";
      const mod = await import(
        `${pathToFileURL(path.join(WORKSPACE_ROOT, "next.config.ts")).href}?t=${Date.now()}-standalone`
      );
      expect(mod.default.output).toBe("standalone");
    }, 15_000);
  });

  describe("desktop/package.json and root package.json isolation", () => {
    it("keeps electron/electron-builder out of root package.json", () => {
      const rootPkg = JSON.parse(
        fs.readFileSync(path.join(WORKSPACE_ROOT, "package.json"), "utf8"),
      );
      expect(rootPkg.dependencies?.electron).toBeUndefined();
      expect(rootPkg.devDependencies?.electron).toBeUndefined();
      expect(rootPkg.dependencies?.["electron-builder"]).toBeUndefined();
      expect(rootPkg.devDependencies?.["electron-builder"]).toBeUndefined();
    });

    it("configures desktop/package.json with electron, NSIS, asar, extraResources, and scripts", () => {
      const desktopPkgPath = path.join(WORKSPACE_ROOT, "desktop", "package.json");
      expect(fs.existsSync(desktopPkgPath)).toBe(true);

      const pkg = JSON.parse(fs.readFileSync(desktopPkgPath, "utf8"));
      expect(pkg.main).toBe("main.js");
      expect(pkg.scripts?.["build:desktop"]).toBeTruthy();
      expect(pkg.scripts?.["pack:win"]).toBeTruthy();
      expect(pkg.scripts?.["dist:win"]).toBeTruthy();
      expect(pkg.devDependencies?.electron).toBeTruthy();
      expect(pkg.devDependencies?.["electron-builder"]).toBeTruthy();

      expect(pkg.build?.asar).toBe(true);
      expect(pkg.build?.win?.target).toContain("nsis");
      expect(pkg.build?.nsis?.oneClick).toBe(false);
      expect(pkg.build?.nsis?.perMachine).toBe(true);
      expect(pkg.build?.nsis?.allowToChangeInstallationDirectory).toBe(true);
      expect(pkg.build?.nsis?.include).toBe("installer.nsh");

      const extraResources = pkg.build?.extraResources;
      expect(Array.isArray(extraResources)).toBe(true);
      const appServerRes = extraResources.find(
        (entry: { from?: string; to?: string; filter?: string[] }) =>
          (entry.from === "resources" && entry.to === ".") ||
          (entry.from === "resources/app-server" && entry.to === "app-server"),
      );
      expect(appServerRes).toBeDefined();
      expect(appServerRes.from).toBe("resources");
      expect(appServerRes.to).toBe(".");
      expect(appServerRes.filter).toContain("app-server/**/*");
    });
  });

  describe("desktop/installer.nsh and desktop/preload.js", () => {
    it("configures Windows Firewall rules on install and uninstall in desktop/installer.nsh", () => {
      const nshPath = path.join(WORKSPACE_ROOT, "desktop", "installer.nsh");
      expect(fs.existsSync(nshPath)).toBe(true);
      const content = fs.readFileSync(nshPath, "utf8");

      expect(content).toContain("!macro customInstall");
      expect(content).toContain("netsh advfirewall firewall add rule");
      expect(content).toContain("PonelePlay.exe");
      expect(content).toMatch(/profile=[^\r\n]*private,public/i);

      expect(content).toContain("!macro customUnInstall");
      expect(content).toContain("netsh advfirewall firewall delete rule");
    });

    it("provides a sandbox-safe desktop/preload.js using contextBridge", () => {
      const preloadPath = path.join(WORKSPACE_ROOT, "desktop", "preload.js");
      expect(fs.existsSync(preloadPath)).toBe(true);
      const content = fs.readFileSync(preloadPath, "utf8");
      expect(content).toContain("contextBridge.exposeInMainWorld");
      expect(content).toContain("setAudioEqualizer");
      expect(content).toContain("poneleplay:eq-config");
      expect(content).not.toContain("nodeIntegration");
    });
  });

  describe("desktop/main.js pure lifecycle & tray helpers", () => {
    it("contains single-instance lock, tray menu items, network guard, and window.destroy() for low RAM", () => {
      const mainPath = path.join(WORKSPACE_ROOT, "desktop", "main.js");
      const lifecyclePath = path.join(WORKSPACE_ROOT, "desktop", "lib", "lifecycle.js");
      expect(fs.existsSync(mainPath)).toBe(true);
      expect(fs.existsSync(lifecyclePath)).toBe(true);
      const source = fs.readFileSync(mainPath, "utf8");
      const combinedSource = `${source}\n${fs.readFileSync(lifecyclePath, "utf8")}`;

      expect(source).toContain("requestSingleInstanceLock");
      expect(source).toContain("second-instance");
      expect(source).toContain("mainWindow.destroy()");
      expect(source).toContain("/panel/login");
      expect(source).toContain("installLocalOnlyNetworkGuard");
      expect(source).toContain("will-navigate");
      expect(source).toContain("setWindowOpenHandler");
      expect(source).toContain("backgroundThrottling: false");
      expect(source).toContain("autoplay-policy");
      expect(source).toContain("no-user-gesture-required");
      expect(source).toContain("poneleplay:eq-config");
      expect(combinedSource).toContain("onBeforeSendHeaders");
      expect(combinedSource).toContain("Modo Bandeja (Ocultar UI — máx. ahorro RAM)");
      expect(combinedSource).toContain("Abrir PonelePlay");
      expect(combinedSource).toContain("Salir por completo");
    });

    it("strips inherited cloud credentials and blocks supabase/workers/netlify/poneleplay requests", () => {
      const mainModule = require(path.join(WORKSPACE_ROOT, "desktop", "main.js"));

      const sanitizedEnv = mainModule.buildLocalServerEnv(
        {
          PATH: "C:\\Windows\\System32",
          NEXT_PUBLIC_SUPABASE_URL: "https://kbeljbnrnyxfjwmdpaew.supabase.co",
          NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key",
          SUPABASE_SERVICE_ROLE_KEY: "service-role",
          NEXT_PUBLIC_SYNC_WS_URL: "wss://poneleplay-sync.workers.dev",
          SYNC_HTTP_URL: "https://poneleplay-sync.workers.dev",
          SYNC_SHARED_SECRET: "secret",
        },
        "C:\\Users\\Test\\AppData\\Roaming\\PonelePlay",
      );

      expect(sanitizedEnv.NEXT_PUBLIC_SUPABASE_URL).toBeUndefined();
      expect(sanitizedEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY).toBeUndefined();
      expect(sanitizedEnv.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
      expect(sanitizedEnv.NEXT_PUBLIC_SYNC_WS_URL).toBeUndefined();
      expect(sanitizedEnv.SYNC_HTTP_URL).toBeUndefined();
      expect(sanitizedEnv.SYNC_SHARED_SECRET).toBeUndefined();

      expect(mainModule.isBlockedCloudUrl("https://kbeljbnrnyxfjwmdpaew.supabase.co/rest/v1/venues")).toBe(true);
      expect(mainModule.isBlockedCloudUrl("wss://poneleplay-sync.martinsgons709.workers.dev/ws/bar")).toBe(true);
      expect(mainModule.isBlockedCloudUrl("https://poneleplay.netlify.app/tv.apk")).toBe(true);
      expect(mainModule.isBlockedCloudUrl("https://poneleplay.com/login")).toBe(true);

      expect(mainModule.isBlockedCloudUrl("http://127.0.0.1:3000/panel")).toBe(false);
      expect(mainModule.isBlockedCloudUrl("http://192.168.1.50:3000/api/tv/bar")).toBe(false);
      expect(mainModule.isBlockedCloudUrl("https://www.youtube.com/iframe_api")).toBe(false);
      expect(mainModule.isBlockedCloudUrl("https://lrclib.net/api/get")).toBe(false);

      let registeredHandler:
        | ((details: { url: string }, cb: (res: { cancel: boolean }) => void) => void)
        | null = null;
      let registeredHeaderHandler:
        | ((
            details: { url: string; requestHeaders?: Record<string, string> },
            cb: (res: { requestHeaders: Record<string, string> }) => void,
          ) => void)
        | null = null;
      const fakeSession = {
        webRequest: {
          onBeforeRequest(handler: (details: { url: string }, cb: (res: { cancel: boolean }) => void) => void) {
            registeredHandler = handler;
          },
          onBeforeSendHeaders(
            handler: (
              details: { url: string; requestHeaders?: Record<string, string> },
              cb: (res: { requestHeaders: Record<string, string> }) => void,
            ) => void,
          ) {
            registeredHeaderHandler = handler;
          },
        },
      };

      expect(mainModule.installLocalOnlyNetworkGuard(fakeSession)).toBe(true);
      expect(registeredHandler).not.toBeNull();
      expect(registeredHeaderHandler).not.toBeNull();

      let blockedRes: { cancel: boolean } | null = null;
      registeredHandler!(
        { url: "https://kbeljbnrnyxfjwmdpaew.supabase.co/auth/v1/token" },
        (res) => {
          blockedRes = res;
        },
      );
      expect(blockedRes).toEqual({ cancel: true });

      let allowedRes: { cancel: boolean } | null = null;
      registeredHandler!(
        { url: "http://127.0.0.1:3000/api/local/auth" },
        (res) => {
          allowedRes = res;
        },
      );
      expect(allowedRes).toEqual({ cancel: false });

      const headerCases: Array<{
        url: string;
        input: Record<string, string>;
        expectedReferer?: string;
        expectedUa?: string;
      }> = [
        {
          url: "https://www.youtube.com/embed/4BXIuQWhrZ8?autoplay=1",
          input: {
            referer: "http://127.0.0.1:3000/panel/revlov",
            "User-Agent": "Mozilla/5.0 Chrome/144.0.0.0 Electron/35.0.0 poneleplay-desktop/0.1.0 Safari/537.36",
          },
          expectedReferer: "http://localhost:3000/",
          expectedUa: "Mozilla/5.0 Chrome/144.0.0.0 Safari/537.36",
        },
        {
          url: "https://www.youtube-nocookie.com/embed/EochZ-iyrqQ",
          input: {
            Referer: "http://192.168.18.2:3000/player/revlov",
          },
          expectedReferer: "http://localhost:3000/",
        },
        {
          url: "https://www.youtube.com/iframe_api",
          input: {},
          expectedReferer: "http://localhost:3000/",
        },
        {
          url: "http://127.0.0.1:3000/api/tv/revlov",
          input: {
            Referer: "http://127.0.0.1:3000/panel/revlov",
            "User-Agent": "Electron/35.0.0",
          },
          expectedReferer: "http://127.0.0.1:3000/panel/revlov",
          expectedUa: "Electron/35.0.0",
        },
      ];

      for (const tc of headerCases) {
        let outHeaders: Record<string, string> | null = null;
        registeredHeaderHandler!(
          { url: tc.url, requestHeaders: tc.input },
          (res) => {
            outHeaders = res.requestHeaders;
          },
        );
        expect(outHeaders).not.toBeNull();
        expect(outHeaders!.Referer).toBe(tc.expectedReferer);
        if (tc.url.includes("youtube")) {
          expect(outHeaders!.referer).toBeUndefined();
        }
        if (tc.expectedUa !== undefined) {
          expect(outHeaders!["User-Agent"]).toBe(tc.expectedUa);
        }
      }
    });

    it("can be required in Node without Electron and builds deterministic server spawn env/args", () => {
      const mainModule = require(path.join(WORKSPACE_ROOT, "desktop", "main.js"));
      expect(typeof mainModule.buildLocalServerEnv).toBe("function");
      expect(typeof mainModule.buildLocalServerSpawnSpec).toBe("function");
      expect(typeof mainModule.parsePortFromServerLog).toBe("function");
      expect(typeof mainModule.waitForLocalServerReady).toBe("function");
      expect(typeof mainModule.terminateChildProcess).toBe("function");
      expect(typeof mainModule.createTrayMenuTemplate).toBe("function");

      const dataDir = "C:\\Users\\Test\\AppData\\Roaming\\PonelePlay";
      const env = mainModule.buildLocalServerEnv(
        { PATH: "C:\\Windows\\System32", EXISTING: "keep" },
        dataDir,
        { standaloneDir: "C:\\Program Files\\PonelePlay\\resources\\app-server" },
      );

      expect(env.EXISTING).toBe("keep");
      expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(env.PONELEPLAY_RUNTIME).toBe("local");
      expect(env.NEXT_PUBLIC_PONELEPLAY_RUNTIME).toBe("local");
      expect(env.PONELEPLAY_DATA_DIR).toBe(dataDir);
      expect(env.PONELEPLAY_STANDALONE_DIR).toBe(
        "C:\\Program Files\\PonelePlay\\resources\\app-server",
      );
      expect(env.NODE_ENV).toBe("production");

      const spec = mainModule.buildLocalServerSpawnSpec({
        execPath: "C:\\Program Files\\PonelePlay\\PonelePlay.exe",
        serverRoot: "C:\\Program Files\\PonelePlay\\resources\\app-server",
        dataDir,
        baseEnv: {},
      });

      expect(spec.command).toBe("C:\\Program Files\\PonelePlay\\PonelePlay.exe");
      expect(spec.args[0]).toBe(
        path.join(
          "C:\\Program Files\\PonelePlay\\resources\\app-server",
          "server",
          "local-server.mjs",
        ),
      );
      expect(spec.args).toContain(`--data-dir=${dataDir}`);
      expect(spec.env.ELECTRON_RUN_AS_NODE).toBe("1");

      // Node 22 (e.g. Electron 35) passes --experimental-sqlite; Node 24 omits it
      const node22Spec = mainModule.buildLocalServerSpawnSpec({
        execPath: "C:\\Program Files\\PonelePlay\\PonelePlay.exe",
        serverRoot: "C:\\Program Files\\PonelePlay\\resources\\app-server",
        dataDir,
        baseEnv: {},
        nodeVersion: "22.14.0",
      });
      expect(node22Spec.args[0]).toBe("--experimental-sqlite");
      expect(node22Spec.args[1]).toBe(
        path.join(
          "C:\\Program Files\\PonelePlay\\resources\\app-server",
          "server",
          "local-server.mjs",
        ),
      );

      const node24Spec = mainModule.buildLocalServerSpawnSpec({
        execPath: "C:\\Program Files\\PonelePlay\\PonelePlay.exe",
        serverRoot: "C:\\Program Files\\PonelePlay\\resources\\app-server",
        dataDir,
        baseEnv: {},
        nodeVersion: "24.14.0",
      });
      expect(node24Spec.args).not.toContain("--experimental-sqlite");
      expect(node24Spec.args[0]).toBe(
        path.join(
          "C:\\Program Files\\PonelePlay\\resources\\app-server",
          "server",
          "local-server.mjs",
        ),
      );
    });

    it("aborts waitForLocalServerReady immediately when child process exits prematurely or shouldAbort triggers", async () => {
      const mainModule = require(path.join(WORKSPACE_ROOT, "desktop", "main.js"));
      const fakeChild = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
      };
      fakeChild.exitCode = null;

      const neverReadyFetch = async () => {
        throw new Error("ECONNREFUSED");
      };

      setTimeout(() => {
        fakeChild.exitCode = 1;
        fakeChild.emit("exit", 1, null);
      }, 25);

      const startedAt = Date.now();
      await expect(
        mainModule.waitForLocalServerReady({
          child: fakeChild,
          ports: [3000],
          timeoutMs: 15000,
          intervalMs: 50,
          fetchImpl: neverReadyFetch,
        }),
      ).rejects.toThrow(/prematurely|exited/i);
      expect(Date.now() - startedAt).toBeLessThan(2000);

      await expect(
        mainModule.waitForLocalServerReady({
          shouldAbort: () => "Child crashed during boot",
          ports: [3000],
          timeoutMs: 15000,
          intervalMs: 50,
          fetchImpl: neverReadyFetch,
        }),
      ).rejects.toThrow(/Child crashed/i);
    });

    it("parses active port from server stdout and polls /api/local/runtime-info", async () => {
      const mainModule = require(path.join(WORKSPACE_ROOT, "desktop", "main.js"));

      expect(
        mainModule.parsePortFromServerLog(
          "[PonelePlay Local] Ready on http://192.168.1.50:3004 (port 3004)",
        ),
      ).toBe(3004);
      expect(mainModule.parsePortFromServerLog("unrelated log line")).toBeNull();

      let calls = 0;
      const fakeFetch = async (url: string) => {
        calls += 1;
        if (url === "http://127.0.0.1:3004/api/local/runtime-info" && calls >= 2) {
          return {
            ok: true,
            async json() {
              return { ok: true, runtime: "local", port: 3004 };
            },
          };
        }
        throw new Error("ECONNREFUSED");
      };

      const ready = await mainModule.waitForLocalServerReady({
        getDiscoveredPort: () => 3004,
        ports: [3000, 3001, 3004],
        timeoutMs: 2000,
        intervalMs: 10,
        fetchImpl: fakeFetch,
      });

      expect(ready.port).toBe(3004);
      expect(ready.url).toBe("http://127.0.0.1:3004");
      expect(ready.info.runtime).toBe("local");
    });

    it("terminates child process with SIGTERM and falls back to SIGKILL if needed", async () => {
      const mainModule = require(path.join(WORKSPACE_ROOT, "desktop", "main.js"));

      const signals: string[] = [];
      const fakeChild = new EventEmitter() as EventEmitter & {
        killed: boolean;
        exitCode: number | null;
        kill: (sig?: string) => boolean;
      };
      fakeChild.killed = false;
      fakeChild.exitCode = null;
      fakeChild.kill = (sig = "SIGTERM") => {
        signals.push(sig);
        if (sig === "SIGKILL") {
          fakeChild.killed = true;
          fakeChild.exitCode = 1;
          fakeChild.emit("exit", 1, sig);
        }
        return true;
      };

      await mainModule.terminateChildProcess(fakeChild, { graceMs: 25 });
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    });

    it("builds tray menu template with Open, Tray Mode, and Quit actions", () => {
      const mainModule = require(path.join(WORKSPACE_ROOT, "desktop", "main.js"));
      const calls: string[] = [];

      const template = mainModule.createTrayMenuTemplate({
        onOpen: () => calls.push("open"),
        onMinimizeToTray: () => calls.push("tray"),
        onQuit: () => calls.push("quit"),
      });

      const labels = template
        .filter((item: { label?: string }) => typeof item.label === "string")
        .map((item: { label: string }) => item.label);

      expect(labels).toContain("Abrir PonelePlay");
      expect(labels).toContain("Modo Bandeja (Ocultar UI — máx. ahorro RAM)");
      expect(labels).toContain("Salir por completo");

      for (const item of template) {
        if (typeof item.click === "function") {
          item.click();
        }
      }
      expect(calls).toEqual(["open", "tray", "quit"]);
    });

    it("guards createOrRestoreWindow when serverUrl is null so early tray/second-instance never leaves a blank BrowserWindow", () => {
      const mainModule = require(path.join(WORKSPACE_ROOT, "desktop", "main.js"));
      expect(typeof mainModule.createWindowLifecycleController).toBe("function");

      const createdWindows: Array<{
        loadedUrls: string[];
        showCount: number;
        focusCount: number;
        restoreCount: number;
        destroyed: boolean;
        minimized: boolean;
        loadURL: (url: string) => Promise<void>;
        show: () => void;
        focus: () => void;
        restore: () => void;
        destroy: () => void;
        isDestroyed: () => boolean;
        isMinimized: () => boolean;
      }> = [];

      const controller = mainModule.createWindowLifecycleController({
        createWindow: ({ url }: { url: string }) => {
          const win = {
            loadedUrls: [url],
            showCount: 0,
            focusCount: 0,
            restoreCount: 0,
            destroyed: false,
            minimized: false,
            async loadURL(nextUrl: string) {
              win.loadedUrls.push(nextUrl);
            },
            show() {
              win.showCount += 1;
            },
            focus() {
              win.focusCount += 1;
            },
            restore() {
              win.minimized = false;
              win.restoreCount += 1;
            },
            destroy() {
              win.destroyed = true;
            },
            isDestroyed() {
              return win.destroyed;
            },
            isMinimized() {
              return win.minimized;
            },
          };
          createdWindows.push(win);
          return win;
        },
      });

      // Early tray double-click / "Abrir PonelePlay" / second-instance before server is ready
      const earlyResult = controller.createOrRestoreWindow();
      expect(earlyResult).toBeNull();
      expect(createdWindows).toHaveLength(0);
      expect(controller.getState().pendingShowWindow).toBe(true);

      // Server finishes booting and reports ready URL
      const readyWin = controller.setServerReady("http://127.0.0.1:3004");
      expect(readyWin).not.toBeNull();
      expect(createdWindows).toHaveLength(1);
      expect(createdWindows[0].loadedUrls).toEqual(["http://127.0.0.1:3004"]);
      expect(controller.getState().pendingShowWindow).toBe(false);
      expect(controller.getState().loadedUrl).toBe("http://127.0.0.1:3004");

      // Second-instance / tray open while window exists & is minimized restores and focuses without blank reload
      createdWindows[0].minimized = true;
      controller.createOrRestoreWindow();
      expect(createdWindows).toHaveLength(1);
      expect(createdWindows[0].restoreCount).toBe(1);
      expect(createdWindows[0].showCount).toBe(1);
      expect(createdWindows[0].focusCount).toBe(1);
      expect(createdWindows[0].loadedUrls).toEqual(["http://127.0.0.1:3004"]);

      // Enter tray mode destroys BrowserWindow to free RAM while keeping serverUrl
      controller.enterTrayMode();
      expect(createdWindows[0].destroyed).toBe(true);
      expect(controller.getState().hasWindow).toBe(false);
      expect(controller.getState().serverUrl).toBe("http://127.0.0.1:3004");

      // Re-opening from tray recreates BrowserWindow and loads serverUrl again
      controller.createOrRestoreWindow();
      expect(createdWindows).toHaveLength(2);
      expect(createdWindows[1].loadedUrls).toEqual(["http://127.0.0.1:3004"]);
    });
  });

  describe("desktop/scripts/prepare-standalone.mjs", () => {
    it("copies .next/standalone, .next/static, public/, server/, and transpiles src/lib/{local,sync,domain} to runnable .mjs with zero .ts files", async () => {
      const prepScriptPath = path.join(
        WORKSPACE_ROOT,
        "desktop",
        "scripts",
        "prepare-standalone.mjs",
      );
      expect(fs.existsSync(prepScriptPath)).toBe(true);

      const { prepareStandalone } = await import(pathToFileURL(prepScriptPath).href);
      expect(typeof prepareStandalone).toBe("function");

      const fakeRepo = makeTempDir("poneleplay-repo-");
      const outDir = path.join(fakeRepo, "desktop", "resources", "app-server");

      // Create fixture standalone + static + public + server + src/lib/{local,sync,domain}
      fs.mkdirSync(path.join(fakeRepo, ".next", "standalone", ".next"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, ".next", "static", "chunks"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "public"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "server"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "src", "lib", "local", "network"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "src", "lib", "sync"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "src", "lib", "domain"), { recursive: true });

      fs.writeFileSync(
        path.join(fakeRepo, ".next", "standalone", "server.js"),
        "// next standalone server\n",
      );
      fs.writeFileSync(
        path.join(fakeRepo, ".next", "standalone", "package.json"),
        JSON.stringify({ name: "poneleplay", version: "0.1.0" }),
      );
      fs.writeFileSync(
        path.join(fakeRepo, ".next", "standalone", ".next", "required-server-files.json"),
        JSON.stringify({ config: { output: "standalone" } }),
      );
      fs.writeFileSync(
        path.join(fakeRepo, ".next", "static", "chunks", "app.js"),
        "console.log('chunk');",
      );
      fs.writeFileSync(path.join(fakeRepo, "public", "favicon.ico"), "icon");
      fs.writeFileSync(
        path.join(fakeRepo, "server", "local-server.mjs"),
        "// local server entry\n",
      );
      fs.writeFileSync(
        path.join(fakeRepo, "src", "lib", "domain", "codes.ts"),
        "export const CODE_LENGTH: number = 6;\n",
      );
      fs.writeFileSync(
        path.join(fakeRepo, "src", "lib", "sync", "room-engine.ts"),
        "export const ENGINE_VERSION: string = '1.0';\n",
      );
      fs.writeFileSync(
        path.join(fakeRepo, "src", "lib", "local", "network", "lan-info.ts"),
        [
          'import { CODE_LENGTH } from "@/lib/domain/codes";',
          'import { ENGINE_VERSION } from "../../sync/room-engine";',
          "export const summary = (): string => `${CODE_LENGTH}:${ENGINE_VERSION}`;",
        ].join("\n"),
      );

      // Put stale file in outDir & stray .worktrees in standalone to verify cleanup
      fs.mkdirSync(path.join(fakeRepo, ".next", "standalone", ".worktrees", "old"), { recursive: true });
      fs.writeFileSync(path.join(fakeRepo, ".next", "standalone", ".worktrees", "old", "x.js"), "x");
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "stale.txt"), "old");

      await prepareStandalone({ projectRoot: fakeRepo, outputDir: outDir });

      expect(fs.existsSync(path.join(outDir, "stale.txt"))).toBe(false);
      expect(fs.existsSync(path.join(outDir, ".worktrees"))).toBe(false);
      expect(fs.existsSync(path.join(outDir, "server.js"))).toBe(true);
      expect(fs.existsSync(path.join(outDir, ".next", "required-server-files.json"))).toBe(true);
      expect(fs.existsSync(path.join(outDir, ".next", "static", "chunks", "app.js"))).toBe(true);
      expect(fs.existsSync(path.join(outDir, "public", "favicon.ico"))).toBe(true);
      expect(fs.existsSync(path.join(outDir, "server", "local-server.mjs"))).toBe(true);

      // Transpiled .mjs outputs exist and zero .ts files remain under outDir/src
      const lanInfoMjs = path.join(outDir, "src", "lib", "local", "network", "lan-info.mjs");
      const roomEngineMjs = path.join(outDir, "src", "lib", "sync", "room-engine.mjs");
      const domainCodesMjs = path.join(outDir, "src", "lib", "domain", "codes.mjs");
      expect(fs.existsSync(lanInfoMjs)).toBe(true);
      expect(fs.existsSync(roomEngineMjs)).toBe(true);
      expect(fs.existsSync(domainCodesMjs)).toBe(true);
      expect(fs.existsSync(path.join(outDir, "src", "lib", "local", "network", "lan-info.ts"))).toBe(false);
      expect(fs.existsSync(path.join(outDir, "src", "lib", "sync", "room-engine.ts"))).toBe(false);
      expect(fs.existsSync(path.join(outDir, "src", "lib", "domain", "codes.ts"))).toBe(false);

      // Verify transpiled module executes in Node with rewritten .mjs relative imports
      const compiledMod = await import(`${pathToFileURL(lanInfoMjs).href}?t=${Date.now()}`);
      expect(compiledMod.summary()).toBe("6:1.0");
    }, 15_000);

    it("throws an explicit error when .next/standalone has not been built", async () => {
      const prepScriptPath = path.join(
        WORKSPACE_ROOT,
        "desktop",
        "scripts",
        "prepare-standalone.mjs",
      );
      const { prepareStandalone } = await import(pathToFileURL(prepScriptPath).href);
      const emptyRepo = makeTempDir("poneleplay-empty-");

      await expect(
        prepareStandalone({
          projectRoot: emptyRepo,
          outputDir: path.join(emptyRepo, "desktop", "resources", "app-server"),
        }),
      ).rejects.toThrow(/standalone/i);
    });

    it("unwraps nested standalone root produced in worktree/monorepo builds", async () => {
      const prepScriptPath = path.join(
        WORKSPACE_ROOT,
        "desktop",
        "scripts",
        "prepare-standalone.mjs",
      );
      const { prepareStandalone } = await import(pathToFileURL(prepScriptPath).href);

      const fakeRepo = makeTempDir("poneleplay-nested-");
      const nestedRoot = path.join(
        fakeRepo,
        ".next",
        "standalone",
        ".worktrees",
        "feat-local-desktop",
      );
      const outDir = path.join(fakeRepo, "desktop", "resources", "app-server");

      fs.mkdirSync(path.join(nestedRoot, ".next"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "server"), { recursive: true });
      fs.writeFileSync(path.join(nestedRoot, "server.js"), "// nested standalone\n");
      fs.writeFileSync(
        path.join(nestedRoot, ".next", "required-server-files.json"),
        JSON.stringify({ config: { output: "standalone" } }),
      );
      fs.writeFileSync(path.join(fakeRepo, "server", "local-server.mjs"), "// entry\n");

      await prepareStandalone({ projectRoot: fakeRepo, outputDir: outDir });
      expect(fs.existsSync(path.join(outDir, "server.js"))).toBe(true);
      expect(fs.existsSync(path.join(outDir, ".next", "required-server-files.json"))).toBe(true);
      expect(fs.existsSync(path.join(outDir, "server", "local-server.mjs"))).toBe(true);
    });
  });

  describe("lan-info standalone resolution", () => {
    it("resolves standalone root from PONELEPLAY_STANDALONE_DIR or packaged standalone files", async () => {
      const lanInfo = await import("../network/lan-info");
      expect(typeof lanInfo.resolveStandaloneAppDir).toBe("function");

      const standaloneDir = makeTempDir("poneleplay-standalone-");
      fs.mkdirSync(path.join(standaloneDir, ".next"), { recursive: true });
      fs.writeFileSync(path.join(standaloneDir, "server.js"), "// standalone\n");
      fs.writeFileSync(
        path.join(standaloneDir, ".next", "required-server-files.json"),
        JSON.stringify({ config: { output: "standalone" } }),
      );

      process.env.PONELEPLAY_STANDALONE_DIR = standaloneDir;
      expect(lanInfo.resolveStandaloneAppDir(WORKSPACE_ROOT, false)).toBe(standaloneDir);

      delete process.env.PONELEPLAY_STANDALONE_DIR;
      expect(lanInfo.resolveStandaloneAppDir(standaloneDir, false)).toBe(standaloneDir);
      expect(lanInfo.resolveStandaloneAppDir(WORKSPACE_ROOT, true)).toBeNull();
    });
  });

  describe("/api/tv/version runtime APK URL & v3.5.1 metadata", () => {
    it("returns local LAN apkUrl in local runtime and netlify apkUrl in cloud runtime", async () => {
      const prevRuntime = process.env.PONELEPLAY_RUNTIME;
      const prevPublicRuntime = process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
      const prevLanIp = process.env.PONELEPLAY_LAN_IP;
      const prevPort = process.env.PORT;

      try {
        const { GET } = await import("../../../app/api/tv/version/route");

        process.env.PONELEPLAY_RUNTIME = "local";
        process.env.PONELEPLAY_LAN_IP = "192.168.1.50";
        process.env.PORT = "3000";

        const localReq = new NextRequest("http://127.0.0.1:3000/api/tv/version", {
          headers: { host: "127.0.0.1:3000" },
        });
        const localRes = await GET(localReq);
        const localBody = (await localRes.json()) as {
          ok: boolean;
          versionCode: number;
          versionName: string;
          apkUrl: string;
        };
        expect(localBody.ok).toBe(true);
        expect(localBody.versionCode).toBe(17);
        expect(localBody.versionName).toBe("3.5.1");
        expect(localBody.apkUrl).toBe("http://192.168.1.50:3000/tv.apk");

        process.env.PONELEPLAY_RUNTIME = "cloud";
        delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
        const cloudReq = new NextRequest("https://poneleplay.netlify.app/api/tv/version", {
          headers: { host: "poneleplay.netlify.app" },
        });
        const cloudRes = await GET(cloudReq);
        const cloudBody = (await cloudRes.json()) as {
          ok: boolean;
          versionCode: number;
          versionName: string;
          apkUrl: string;
        };
        expect(cloudBody.ok).toBe(true);
        expect(cloudBody.versionCode).toBe(17);
        expect(cloudBody.versionName).toBe("3.5.1");
        expect(cloudBody.apkUrl).toBe("https://poneleplay.netlify.app/tv.apk");
      } finally {
        if (prevRuntime === undefined) delete process.env.PONELEPLAY_RUNTIME;
        else process.env.PONELEPLAY_RUNTIME = prevRuntime;
        if (prevPublicRuntime === undefined) delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
        else process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = prevPublicRuntime;
        if (prevLanIp === undefined) delete process.env.PONELEPLAY_LAN_IP;
        else process.env.PONELEPLAY_LAN_IP = prevLanIp;
        if (prevPort === undefined) delete process.env.PORT;
        else process.env.PORT = prevPort;
      }
    });

    it("maps LICENSE_LIMIT_TV RPC error to readable Spanish UI message while preserving error code contract", async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const { ensureDbSchemaReady } = await import("../db/rpc-schema");
      const { executeLocalRpc, getLocalLicensePolicyHook, setLocalLicensePolicyHook, registerLocalLicensePolicyHook } =
        await import("../db/rpcs");
      const { initializeTrialIfNeeded } = await import("../license/license-service");
      const { getMachineId } = await import("../license/machine-id");
      const { formatPairingLicenseError } = await import("../../api/tv-pairing");

      const prevHook = getLocalLicensePolicyHook();
      const db = new DatabaseSync(":memory:");
      try {
        ensureDbSchemaReady(db);
        initializeTrialIfNeeded(db, getMachineId());
        registerLocalLicensePolicyHook();

        const ownerId = "owner-1";
        const venueId = "venue-1";
        const ts = new Date().toISOString();
        db.prepare(
          "INSERT INTO venues (id, owner_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)",
        ).run(venueId, ownerId, "bar-tv-test", "Bar TV Test", ts);
        db.prepare(
          "INSERT INTO player_devices (id, venue_id, name, token_hash, paired_by_owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run("dev-1", venueId, "TV 1", "hash-1", ownerId, ts);
        db.prepare(
          "INSERT INTO tv_pairing_codes (id, venue_slug, code, device_name, raw_token, paired, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
        ).run(
          "pair-1",
          "bar-tv-test",
          "123456",
          "TV 2",
          "raw-tok-2",
          ts,
          new Date(Date.now() + 600_000).toISOString(),
        );

        const res = executeLocalRpc(db, "confirm_tv_pairing_code", {
          p_venue_slug: "bar-tv-test",
          p_code: "123456",
        });
        expect(res.error?.code).toBe("LICENSE_LIMIT_TV");
        expect(res.error?.message).toBe("LICENSE_LIMIT_TV");
        const formatted = formatPairingLicenseError(res.error?.code, res.error?.message);
        expect(formatted).toContain("TV(s) conectadas");
        expect(formatted).toContain("LICENSE_LIMIT_TV");
      } finally {
        setLocalLicensePolicyHook(prevHook);
        db.close();
      }
    });
  });

  describe("/api/mobile/version runtime APK URL & v1.1.0 metadata", () => {
    it("returns local LAN apkUrl in local runtime and netlify apkUrl in cloud runtime", async () => {
      const prevRuntime = process.env.PONELEPLAY_RUNTIME;
      const prevPublicRuntime = process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
      const prevLanIp = process.env.PONELEPLAY_LAN_IP;
      const prevPort = process.env.PORT;

      try {
        const { GET } = await import("../../../app/api/mobile/version/route");

        process.env.PONELEPLAY_RUNTIME = "local";
        process.env.PONELEPLAY_LAN_IP = "192.168.1.50";
        process.env.PORT = "3000";

        const localReq = new NextRequest("http://127.0.0.1:3000/api/mobile/version", {
          headers: { host: "127.0.0.1:3000" },
        });
        const localRes = await GET(localReq);
        const localBody = (await localRes.json()) as {
          ok: boolean;
          versionCode: number;
          versionName: string;
          apkUrl: string;
        };
        expect(localBody.ok).toBe(true);
        expect(localBody.versionCode).toBe(2);
        expect(localBody.versionName).toBe("1.1.0");
        expect(localBody.apkUrl).toBe("http://192.168.1.50:3000/poneleplay-mobile-server.apk");

        process.env.PONELEPLAY_RUNTIME = "cloud";
        delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
        const cloudReq = new NextRequest("https://poneleplay.netlify.app/api/mobile/version", {
          headers: { host: "poneleplay.netlify.app" },
        });
        const cloudRes = await GET(cloudReq);
        const cloudBody = (await cloudRes.json()) as {
          ok: boolean;
          versionCode: number;
          versionName: string;
          apkUrl: string;
        };
        expect(cloudBody.ok).toBe(true);
        expect(cloudBody.versionCode).toBe(2);
        expect(cloudBody.versionName).toBe("1.1.0");
        expect(cloudBody.apkUrl).toBe("https://poneleplay.netlify.app/poneleplay-mobile-server.apk");
      } finally {
        if (prevRuntime === undefined) delete process.env.PONELEPLAY_RUNTIME;
        else process.env.PONELEPLAY_RUNTIME = prevRuntime;
        if (prevPublicRuntime === undefined) delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
        else process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = prevPublicRuntime;
        if (prevLanIp === undefined) delete process.env.PONELEPLAY_LAN_IP;
        else process.env.PONELEPLAY_LAN_IP = prevLanIp;
        if (prevPort === undefined) delete process.env.PORT;
        else process.env.PORT = prevPort;
      }
    });
  });
});

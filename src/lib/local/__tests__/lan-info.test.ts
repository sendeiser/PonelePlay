// @vitest-environment node
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { closeLocalDb, getLocalDb } from "../db/connection";
import { createHotBackup } from "../db/backup";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import { executeLocalRpc, resetLocalLicensePolicyHook } from "../db/rpcs";
import {
  findAvailablePort,
  openAndVerifyLocalDb,
  pickPreferredLanIp,
  startLocalServer,
  type LocalServerHandle,
} from "../network/lan-info";
import { notifySyncRoom } from "../../sync/server-notify";

function makeIface(
  address: string,
  family: "IPv4" | "IPv6" = "IPv4",
  internal = false,
): os.NetworkInterfaceInfo {
  if (family === "IPv4") {
    return {
      address,
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "00:11:22:33:44:55",
      internal,
      cidr: `${address}/24`,
    };
  }
  return {
    address,
    netmask: "ffff:ffff:ffff:ffff::",
    family: "IPv6",
    mac: "00:11:22:33:44:55",
    internal,
    scopeid: 0,
    cidr: `${address}/64`,
  };
}

async function listenServer(port: number, host?: string): Promise<net.Server> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    if (host) {
      srv.listen(port, host, () => resolve());
    } else {
      srv.listen(port, () => resolve());
    }
  });
  return srv;
}

async function closeServer(srv: net.Server): Promise<void> {
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

async function probeTestBind(
  port: number,
  host: string | undefined,
  ignoreUnsupported = false,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    srv.once("error", (err: NodeJS.ErrnoException) => {
      if (
        ignoreUnsupported &&
        (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL")
      ) {
        finish(true);
        return;
      }
      finish(false);
    });
    const opts: net.ListenOptions = {
      port,
      exclusive: true,
      ...(host ? { host } : {}),
    };
    srv.listen(opts, () => srv.close(() => finish(true)));
  });
}

async function isTestPortFreeAllInterfaces(port: number): Promise<boolean> {
  if (!(await probeTestBind(port, "0.0.0.0"))) return false;
  if (!(await probeTestBind(port, "127.0.0.1"))) return false;
  if (!(await probeTestBind(port, "::", true))) return false;
  if (!(await probeTestBind(port, undefined, true))) return false;
  return true;
}

async function findFreeTestBasePort(start = 4400, consecutive = 2): Promise<number> {
  for (let base = start; base <= start + 200; base += 1) {
    let allFree = true;
    for (let offset = 0; offset < consecutive; offset += 1) {
      if (!(await isTestPortFreeAllInterfaces(base + offset))) {
        allFree = false;
        break;
      }
    }
    if (allFree) {
      return base;
    }
  }
  throw new Error(
    `No free consecutive test base port (${consecutive}) found starting at ${start}`,
  );
}

describe("local network lan-info & unified local server", () => {
  let tempDir: string;
  let activeHandle: LocalServerHandle | null = null;
  const openServers: net.Server[] = [];

  const savedEnv = {
    PONELEPLAY_RUNTIME: process.env.PONELEPLAY_RUNTIME,
    NEXT_PUBLIC_PONELEPLAY_RUNTIME: process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME,
    PONELEPLAY_DATA_DIR: process.env.PONELEPLAY_DATA_DIR,
    PONELEPLAY_SESSION_SECRET: process.env.PONELEPLAY_SESSION_SECRET,
    PORT: process.env.PORT,
    PONELEPLAY_LAN_PORT: process.env.PONELEPLAY_LAN_PORT,
    PONELEPLAY_LAN_URL: process.env.PONELEPLAY_LAN_URL,
    PONELEPLAY_LAN_IP: process.env.PONELEPLAY_LAN_IP,
    NEXT_PUBLIC_LAN_HUB_PORT: process.env.NEXT_PUBLIC_LAN_HUB_PORT,
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-lan-"));
    delete process.env.PONELEPLAY_SESSION_SECRET;
  });

  afterEach(async () => {
    if (activeHandle) {
      await activeHandle.shutdown();
      activeHandle = null;
    }
    while (openServers.length > 0) {
      const srv = openServers.pop()!;
      await closeServer(srv);
    }
    closeLocalDb();
    resetLocalLicensePolicyHook();

    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("pickPreferredLanIp", () => {
    it("prioritizes private physical IPv4 (192.168.x.x > 10.x.x.x) over virtual adapters", () => {
      const ip = pickPreferredLanIp({
        "Loopback Pseudo-Interface 1": [makeIface("127.0.0.1", "IPv4", true)],
        "vEthernet (WSL)": [makeIface("192.168.100.1", "IPv4", false)],
        "Hyper-V Virtual Ethernet Adapter": [makeIface("172.24.0.1", "IPv4", false)],
        Ethernet: [makeIface("10.0.0.25", "IPv4", false)],
        "Wi-Fi": [makeIface("fe80::1", "IPv6", false), makeIface("192.168.1.42", "IPv4", false)],
      });

      expect(ip).toBe("192.168.1.42");
    });

    it("selects 10.x.x.x physical IPv4 when no 192.168.x.x physical interface exists", () => {
      const ip = pickPreferredLanIp({
        "vEthernet (Default Switch)": [makeIface("192.168.50.1", "IPv4", false)],
        "VirtualBox Host-Only Network": [makeIface("192.168.56.1", "IPv4", false)],
        Ethernet: [makeIface("10.12.34.56", "IPv4", false)],
      });

      expect(ip).toBe("10.12.34.56");
    });

    it("falls back to 127.0.0.1 when only loopback, virtual, IPv6, or APIPA interfaces exist", () => {
      expect(pickPreferredLanIp({})).toBe("127.0.0.1");
      expect(
        pickPreferredLanIp({
          Loopback: [makeIface("127.0.0.1", "IPv4", true)],
          "vEthernet (Hyper-V)": [makeIface("172.20.16.1", "IPv4", false)],
          "Wi-Fi": [makeIface("169.254.12.34", "IPv4", false), makeIface("::1", "IPv6", true)],
        }),
      ).toBe("127.0.0.1");
    });
  });

  describe("findAvailablePort", () => {
    it("skips an occupied port and returns the next available port", async () => {
      const basePort = await findFreeTestBasePort(3900, 2);
      const blocker = await listenServer(basePort);
      openServers.push(blocker);

      const port = await findAvailablePort(basePort, basePort + 10);
      expect(port).toBeGreaterThanOrEqual(basePort + 1);
      expect(port).toBeLessThanOrEqual(basePort + 10);
    });

    it("skips a port bound specifically on 127.0.0.1 and returns the next free port", async () => {
      const basePort = await findFreeTestBasePort(3920);
      const blocker = await listenServer(basePort, "127.0.0.1");
      openServers.push(blocker);

      const port = await findAvailablePort(basePort, basePort + 5);
      expect(port).toBe(basePort + 1);
    });

    it("throws a clear error when every port in the range is occupied", async () => {
      const basePort = await findFreeTestBasePort(3940);
      openServers.push(await listenServer(basePort, "127.0.0.1"));
      openServers.push(await listenServer(basePort + 1, "127.0.0.1"));

      await expect(findAvailablePort(basePort, basePort + 1, "127.0.0.1")).rejects.toThrow(
        /No available port/i,
      );
    });
  });

  describe("startLocalServer + SyncRoomEngine WS + Bonjour + clean shutdown", () => {
    it("initializes SQLite/session/backups/trial, serves HTTP + WS SyncRoomEngine, publishes Bonjour, and shuts down cleanly", async () => {
      const basePort = await findFreeTestBasePort(4100);
      const publishedCalls: Array<{
        name: string;
        type: string;
        protocol?: string;
        port: number;
        txt?: Record<string, unknown>;
      }> = [];
      let unpublishAllCalled = false;
      let destroyCalled = false;

      activeHandle = await startLocalServer({
        port: basePort,
        endPort: basePort + 10,
        dataDir: tempDir,
        enableNext: false,
        bonjourFactory: () => ({
          publish(opts) {
            publishedCalls.push(opts);
            return {
              stop: (cb?: () => void) => cb?.(),
            };
          },
          unpublishAll(cb?: () => void) {
            unpublishAllCalled = true;
            cb?.();
          },
          destroy(cb?: () => void) {
            destroyCalled = true;
            cb?.();
          },
        }),
      });

      expect(activeHandle.port).toBe(basePort);
      expect(activeHandle.lanUrl).toMatch(new RegExp(`^http://[^:]+:${basePort}$`));

      // Session secret preloaded + runtime env populated
      const secretPath = path.join(tempDir, "session.secret");
      expect(fs.existsSync(secretPath)).toBe(true);
      expect(process.env.PONELEPLAY_SESSION_SECRET).toBe(fs.readFileSync(secretPath, "utf8").trim());
      expect(process.env.PONELEPLAY_RUNTIME).toBe("local");
      expect(process.env.PORT).toBe(String(basePort));
      expect(process.env.PONELEPLAY_LAN_PORT).toBe(String(basePort));
      expect(process.env.PONELEPLAY_LAN_URL).toBe(activeHandle.lanUrl);

      // Backup rotated + trial license seeded
      const backupsDir = path.join(tempDir, "backups");
      expect(fs.existsSync(backupsDir)).toBe(true);
      expect(fs.readdirSync(backupsDir).length).toBeGreaterThanOrEqual(1);

      const db = getLocalDb();
      const license = db
        .prepare(
          "SELECT id, plan, machine_id, max_tvs, max_guests, activated_at, expires_at FROM local_license_state WHERE id = 1",
        )
        .get() as
        | {
            id: number;
            plan: string;
            machine_id: string;
            max_tvs: number;
            max_guests: number;
            activated_at: number;
            expires_at: number;
          }
        | undefined;
      expect(license).toMatchObject({
        id: 1,
        plan: "trial_7d",
        max_tvs: 1,
        max_guests: 15,
      });
      expect(license?.machine_id).toMatch(/^[a-f0-9]{64}$/);
      expect((license?.expires_at ?? 0) - (license?.activated_at ?? 0)).toBe(
        7 * 24 * 60 * 60 * 1000,
      );

      // License policy hook is active on boot (enforcing trial maxTvs = 1)
      db.prepare(
        "INSERT INTO venues (id, owner_id, name, slug, accent_color) VALUES ('v-boot', 'o-boot', 'Boot Bar', 'boot-bar', '#FFB703')",
      ).run();
      expect(
        executeLocalRpc(db, "owner_pair_player", { p_venue_id: "v-boot", p_name: "TV 1" }).error,
      ).toBeNull();
      expect(
        executeLocalRpc(db, "owner_pair_player", { p_venue_id: "v-boot", p_name: "TV 2" }).error
          ?.code,
      ).toBe("LICENSE_LIMIT_TV");

      // Bonjour _poneleplay._tcp advertised with TXT { mode: "local", version, port }
      expect(publishedCalls).toHaveLength(1);
      expect(publishedCalls[0]).toMatchObject({
        type: "poneleplay",
        protocol: "tcp",
        port: basePort,
        txt: {
          mode: "local",
          version: expect.any(String),
          port: String(basePort),
        },
      });

      // HTTP /health responds
      const healthRes = await fetch(`http://127.0.0.1:${basePort}/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      expect(healthJson).toMatchObject({
        ok: true,
        runtime: "local",
        port: basePort,
        mdnsPublished: true,
      });

      // WebSocket SyncRoomEngine on /ws/sync?slug=bar-uno and /ws/bar-uno
      const masterWs = new WebSocket(`ws://127.0.0.1:${basePort}/ws/sync?slug=bar-uno&role=master&clientId=m1`);
      const tvWs = new WebSocket(`ws://127.0.0.1:${basePort}/ws/bar-uno?role=tv&clientId=tv1`);

      const masterMessages: Array<Record<string, unknown>> = [];
      const tvMessages: Array<Record<string, unknown>> = [];

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          masterWs.once("open", () => resolve());
          masterWs.once("error", reject);
        }),
        new Promise<void>((resolve, reject) => {
          tvWs.once("open", () => resolve());
          tvWs.once("error", reject);
        }),
      ]);

      masterWs.on("message", (raw) => {
        const text = raw.toString("utf8");
        if (text !== "pong") masterMessages.push(JSON.parse(text) as Record<string, unknown>);
      });
      tvWs.on("message", (raw) => {
        const text = raw.toString("utf8");
        if (text !== "pong") tvMessages.push(JSON.parse(text) as Record<string, unknown>);
      });

      // Clock ping/pong
      masterWs.send(JSON.stringify({ type: "clock:ping", clientSentMs: 123456 }));
      // Playback command should broadcast sync:anchor to TV
      masterWs.send(
        JSON.stringify({
          type: "playback:command",
          command: "set_volume",
          payload: { volume: 65 },
        }),
      );

      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const tick = () => {
          const hasPong = masterMessages.some(
            (m) => m.type === "clock:pong" && m.clientSentMs === 123456,
          );
          const hasAnchorOnTv = tvMessages.some(
            (m) =>
              m.type === "sync:anchor" &&
              (m.anchor as { volume?: number } | undefined)?.volume === 65,
          );
          if (hasPong && hasAnchorOnTv) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(
              new Error(
                `Timed out waiting for WS messages. master=${JSON.stringify(masterMessages)}, tv=${JSON.stringify(tvMessages)}`,
              ),
            );
            return;
          }
          setTimeout(tick, 20);
        };
        tick();
      });

      // Ready-Barrier coordination: play_now -> sync:preload -> sync:ready -> sync:go
      masterWs.send(
        JSON.stringify({
          type: "playback:command",
          command: "play_now",
          useBarrier: true,
          payload: {
            track: {
              itemId: "item-1",
              trackId: "track-1",
              title: "Test Song",
              artist: "Test Artist",
              source: "youtube",
              youtubeVideoId: "dQw4w9WgXcQ",
              durationSeconds: 212,
            },
          },
        }),
      );

      const preload = await new Promise<{ barrierId: string }>((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const tick = () => {
          const found = tvMessages.find((m) => m.type === "sync:preload") as
            | { barrierId?: string }
            | undefined;
          if (found?.barrierId) {
            resolve({ barrierId: found.barrierId });
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error(`Timed out waiting for sync:preload: ${JSON.stringify(tvMessages)}`));
            return;
          }
          setTimeout(tick, 20);
        };
        tick();
      });

      masterWs.send(
        JSON.stringify({ type: "sync:ready", barrierId: preload.barrierId, clientId: "m1" }),
      );
      tvWs.send(
        JSON.stringify({ type: "sync:ready", barrierId: preload.barrierId, clientId: "tv1" }),
      );

      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const tick = () => {
          const hasGoOnTv = tvMessages.some(
            (m) => m.type === "sync:go" && m.barrierId === preload.barrierId,
          );
          const hasGoOnMaster = masterMessages.some(
            (m) => m.type === "sync:go" && m.barrierId === preload.barrierId,
          );
          if (hasGoOnTv && hasGoOnMaster) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error(`Timed out waiting for sync:go`));
            return;
          }
          setTimeout(tick, 20);
        };
        tick();
      });

      // Clean shutdown closes WS, Bonjour, HTTP, and SQLite
      const tvClosed = new Promise<void>((resolve) => tvWs.once("close", () => resolve()));
      const masterClosed = new Promise<void>((resolve) => masterWs.once("close", () => resolve()));

      await activeHandle.shutdown();
      // Idempotent second call
      await activeHandle.shutdown();
      activeHandle = null;

      await Promise.all([tvClosed, masterClosed]);
      expect(unpublishAllCalled).toBe(true);
      expect(destroyCalled).toBe(true);
      expect(db.isOpen).toBe(false);

      // Port is released after shutdown
      const reacquired = await findAvailablePort(basePort, basePort, "127.0.0.1");
      expect(reacquired).toBe(basePort);
    });

    it("removes previous clientId from SyncRoomEngine when room:join changes clientId", async () => {
      const basePort = await findFreeTestBasePort(4200);
      activeHandle = await startLocalServer({
        port: basePort,
        endPort: basePort + 10,
        dataDir: tempDir,
        enableNext: false,
        enableMdns: false,
      });

      const ws = new WebSocket(
        `ws://127.0.0.1:${basePort}/ws/swap-room?role=master&clientId=old-master-id`,
      );
      const messages: Array<{
        type: string;
        snapshot?: {
          connectedClients: { masterCount: number; tvCount: number; clientCount: number; bridgeCount: number };
          peers?: Array<{ clientId: string; role: string }>;
        };
      }> = [];

      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.on("message", (raw) => {
        const text = raw.toString("utf8");
        if (text !== "pong") messages.push(JSON.parse(text));
      });

      ws.send(
        JSON.stringify({
          type: "room:join",
          slug: "swap-room",
          role: "master",
          clientId: "new-master-id",
        }),
      );

      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const tick = () => {
          const joinedSnap = messages.find(
            (m) =>
              m.type === "room:snapshot" &&
              m.snapshot?.peers?.some((p) => p.clientId === "new-master-id"),
          );
          if (joinedSnap) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error(`Timed out waiting for swapped snapshot: ${JSON.stringify(messages)}`));
            return;
          }
          setTimeout(tick, 20);
        };
        tick();
      });

      const latestSnap = [...messages]
        .reverse()
        .find((m) => m.type === "room:snapshot")?.snapshot;
      expect(latestSnap?.connectedClients.masterCount).toBe(1);
      expect(latestSnap?.peers?.map((p) => p.clientId)).toEqual(["new-master-id"]);

      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      ws.close();
      await closed;

      // Verify /health shows 0 masters remaining after close (no leaked old-master-id)
      await new Promise((r) => setTimeout(r, 30));
      const healthRes = await fetch(`http://127.0.0.1:${basePort}/health`);
      const healthJson = (await healthRes.json()) as {
        rooms: Array<{ slug: string; presence: { masterCount: number } }>;
      };
      const roomSummary = healthJson.rooms.find((r) => r.slug === "swap-room");
      expect(roomSummary?.presence.masterCount).toBe(0);
    });

    it("handles malformed percent-encoding and invalid Host headers on HTTP and WS upgrade without crashing", async () => {
      const basePort = await findFreeTestBasePort(4250);
      activeHandle = await startLocalServer({
        port: basePort,
        endPort: basePort + 10,
        dataDir: tempDir,
        enableNext: false,
        enableMdns: false,
      });

      const sendRawTcp = (rawRequest: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const client = net.createConnection({ port: basePort, host: "127.0.0.1" }, () => {
            client.write(rawRequest);
          });
          let data = "";
          client.on("data", (chunk) => {
            data += chunk.toString("utf8");
          });
          client.on("end", () => resolve(data));
          client.on("close", () => resolve(data));
          client.on("error", (err) => {
            if (data) resolve(data);
            else reject(err);
          });
        });

      // 1. Malformed Host header on HTTP request -> 400 Bad Request, server stays alive
      const badHttpResp = await sendRawTcp(
        "GET /health HTTP/1.1\r\nHost: invalid host name\r\nConnection: close\r\n\r\n",
      );
      expect(badHttpResp).toMatch(/^HTTP\/1\.1 400 /);

      // 2. Malformed percent-encoding on WS upgrade -> 400 Bad Request, server stays alive
      const badUpgradePctResp = await sendRawTcp(
        "GET /ws/%E0%A4%A HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
      expect(badUpgradePctResp).toMatch(/^HTTP\/1\.1 400 /);

      // 3. Malformed Host header on WS upgrade -> 400 Bad Request, server stays alive
      const badUpgradeHostResp = await sendRawTcp(
        "GET /ws/bar-uno HTTP/1.1\r\nHost: [invalid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
      expect(badUpgradeHostResp).toMatch(/^HTTP\/1\.1 400 /);

      // Server remains healthy and responsive
      const healthRes = await fetch(`http://127.0.0.1:${basePort}/health`);
      expect(healthRes.status).toBe(200);
    });

    it("quarantines corrupted poneleplay.db on startup and restores newest valid backup cleanly", async () => {
      // 1. Seed valid DB + hot backup in <tempDir>/backups/
      process.env.PONELEPLAY_DATA_DIR = tempDir;
      const seededDb = getLocalDb();
      ensureDbSchemaReady(seededDb);
      seededDb
        .prepare(
          "INSERT INTO venues (id, owner_id, name, slug, accent_color) VALUES ('v-recover', 'o-recover', 'Bar Rescatado', 'bar-rescatado', '#FFB703')",
        )
        .run();

      const backupsDir = path.join(tempDir, "backups");
      const validBackupPath = path.join(backupsDir, "poneleplay-2026-12-04-valid.sqlite");
      await createHotBackup(seededDb, validBackupPath);
      closeLocalDb();

      // 2. Corrupt active poneleplay.db on disk
      const activeDbPath = path.join(tempDir, "poneleplay.db");
      fs.writeFileSync(activeDbPath, Buffer.from("CORRUPTED_BYTES_NOT_A_SQLITE_HEADER_123456"));

      // 3. Startup recovery quarantines corrupt DB and restores from validBackupPath
      const recoveredDb = await openAndVerifyLocalDb(tempDir);
      const venue = recoveredDb
        .prepare("SELECT name, slug FROM venues WHERE id = 'v-recover'")
        .get() as { name: string; slug: string } | undefined;
      expect(venue).toEqual({ name: "Bar Rescatado", slug: "bar-rescatado" });

      const quarantined = fs
        .readdirSync(tempDir)
        .filter((name) => name.startsWith("poneleplay.db.corrupt-"));
      expect(quarantined).toHaveLength(1);
    });

    it("bridges notifySyncRoom() in local mode via in-process __poneleplayLocalSyncNotifier without calling external Cloudflare Worker", async () => {
      const basePort = await findFreeTestBasePort(4300);
      activeHandle = await startLocalServer({
        port: basePort,
        endPort: basePort + 10,
        dataDir: tempDir,
        enableNext: false,
        enableMdns: false,
      });

      const ws = new WebSocket(`ws://127.0.0.1:${basePort}/ws/local-notify?role=tv&clientId=tv-n1`);
      const received: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.on("message", (raw) => {
        const text = raw.toString("utf8");
        if (text !== "pong") received.push(JSON.parse(text) as Record<string, unknown>);
      });

      const originalFetch = globalThis.fetch;
      const fetchCalls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlStr = typeof input === "string" ? input : input.toString();
        fetchCalls.push(urlStr);
        throw new Error(`Unexpected external fetch: ${urlStr}`);
      }) as unknown as typeof fetch;

      try {
        const notified = await notifySyncRoom("local-notify", {
          partyEvent: { type: "live_dedication", dedication: "Salud!" },
          refreshFromOrigin: false,
        });
        expect(notified).toBe(true);
        expect(fetchCalls).toEqual([]);
      } finally {
        globalThis.fetch = originalFetch;
      }

      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const tick = () => {
          if (received.some((m) => m.type === "party:event")) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error(`Timed out waiting for local party:event: ${JSON.stringify(received)}`));
            return;
          }
          setTimeout(tick, 20);
        };
        tick();
      });

      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      ws.close();
      await closed;
    });
  });
});

import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Bonjour } from "bonjour-service";
import { WebSocket, WebSocketServer } from "ws";
import { getSessionSecret } from "../auth/session";
import { rotateStartupBackups } from "../db/backup";
import { closeLocalDb, getLocalDb } from "../db/connection";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import { registerLocalLicensePolicyHook } from "../db/rpcs";
import { initializeTrialIfNeeded } from "../license/license-service";
import { getMachineId } from "../license/machine-id";
import { getLocalDataDir } from "../runtime";
import type {
  SyncInboundMessage,
  SyncOutboundMessage,
  SyncRole,
} from "../../sync/protocol";
import { SyncRoomEngine } from "../../sync/room-engine";
import type {
  CloudRoomNotifyOptions,
  LocalSyncNotifier,
} from "../../sync/server-notify";

const VIRTUAL_IFACE_PATTERN =
  /(vethernet|wsl|docker|virtualbox|vmware|vbox|hyper-v|loopback|teredo|isatap|tailscale|zerotier|radmin|hamachi|wireguard|openvpn|wintun|npcap|\bvpn\b|\btun\d*\b|\btap\d*\b)/i;

const DEFAULT_START_PORT = 3000;
const DEFAULT_END_PORT = 3010;
const DEFAULT_HOST = "0.0.0.0";

export interface BonjourServiceHandle {
  stop?: (cb?: () => void) => void;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface BonjourLike {
  publish: (opts: {
    name: string;
    type: string;
    protocol?: "tcp" | "udp";
    port: number;
    txt?: Record<string, string>;
  }) => BonjourServiceHandle;
  unpublishAll: (cb?: () => void) => void;
  destroy: (cb?: () => void) => void;
}

export interface StartLocalServerOptions {
  port?: number;
  endPort?: number;
  host?: string;
  dataDir?: string;
  projectDir?: string;
  dev?: boolean;
  enableNext?: boolean;
  enableMdns?: boolean;
  bonjourFactory?: () => BonjourLike;
}

export interface LocalServerHandle {
  port: number;
  lanIp: string;
  lanUrl: string;
  shutdown: () => Promise<void>;
}

interface LanClientMeta {
  clientId: string;
  role: SyncRole;
  deviceId?: string;
  slug: string;
  joinedAtMs: number;
}

interface LocalRoomRuntime {
  slug: string;
  engine: SyncRoomEngine;
  sockets: Map<WebSocket, LanClientMeta>;
  barrierTimer: ReturnType<typeof setTimeout> | null;
  lastHydrateAtMs: number;
}

function isIpv4Family(family: string | number): boolean {
  return family === "IPv4" || family === 4;
}

function isPrivateLanIpv4(ip: string): boolean {
  if (ip.startsWith("192.168.") || ip.startsWith("10.")) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function ipv4PriorityScore(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  if (isPrivateLanIpv4(ip)) return 2;
  return 3;
}

/**
 * Selects the preferred non-internal private IPv4 LAN address, excluding loopback
 * and virtual adapters (vEthernet, Hyper-V, WSL, Docker, VMware, etc.).
 * Falls back to `127.0.0.1` when no physical LAN interface is available.
 */
export function pickPreferredLanIp(
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): string {
  const nets = interfaces ?? os.networkInterfaces();
  const candidates: Array<{ ifaceName: string; address: string }> = [];

  for (const [ifaceName, entries] of Object.entries(nets)) {
    if (!entries || VIRTUAL_IFACE_PATTERN.test(ifaceName)) continue;
    for (const entry of entries) {
      if (!entry || !isIpv4Family(entry.family) || entry.internal) continue;
      const addr = entry.address?.trim();
      if (!addr || addr.startsWith("127.") || addr.startsWith("169.254.")) continue;
      candidates.push({ ifaceName, address: addr });
    }
  }

  if (candidates.length === 0) {
    return "127.0.0.1";
  }

  candidates.sort((a, b) => ipv4PriorityScore(a.address) - ipv4PriorityScore(b.address));
  return candidates[0].address;
}

async function probeBindPort(
  port: number,
  host: string | undefined,
  ignoreUnsupportedAddress = false,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      resolve(available);
    };

    server.once("error", (err: NodeJS.ErrnoException) => {
      if (
        ignoreUnsupportedAddress &&
        (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL")
      ) {
        finish(true);
        return;
      }
      finish(false);
    });

    const listenOptions: net.ListenOptions = {
      port,
      exclusive: true,
      ...(host ? { host } : {}),
    };

    server.listen(listenOptions, () => {
      server.close(() => finish(true));
    });
  });
}

async function isPortFree(port: number, host: string): Promise<boolean> {
  const requestedFree = await probeBindPort(port, host);
  if (!requestedFree) return false;

  // On Windows, listeners on 127.0.0.1 or :: (default unspecified host) do not
  // always collide with 0.0.0.0 in net.Server.listen; verify those too when probing 0.0.0.0.
  if (host === "0.0.0.0") {
    const loopbackFree = await probeBindPort(port, "127.0.0.1");
    if (!loopbackFree) return false;

    const wildcardFree = await probeBindPort(port, undefined, true);
    if (!wildcardFree) return false;
  }

  return true;
}

/**
 * Finds the first available TCP port in `[startPort..endPort]` (defaults to `3000..3010`),
 * throwing a clear error if every port in the range is occupied.
 */
export async function findAvailablePort(
  startPort: number = DEFAULT_START_PORT,
  endPort: number = DEFAULT_END_PORT,
  host: string = DEFAULT_HOST,
): Promise<number> {
  if (!Number.isInteger(startPort) || startPort < 1 || startPort > 65535) {
    throw new Error(`Invalid startPort: ${startPort}`);
  }
  if (!Number.isInteger(endPort) || endPort < startPort || endPort > 65535) {
    throw new Error(`Invalid port range: ${startPort}..${endPort}`);
  }

  for (let port = startPort; port <= endPort; port += 1) {
    if (await isPortFree(port, host)) {
      return port;
    }
  }

  throw new Error(`No available port found in range ${startPort}..${endPort} on ${host}`);
}

function resolveProjectRoot(explicitDir?: string): string {
  if (explicitDir) {
    return path.resolve(explicitDir);
  }
  const standaloneEnv = process.env.PONELEPLAY_STANDALONE_DIR?.trim();
  if (standaloneEnv) {
    return path.resolve(standaloneEnv);
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(moduleDir, "../../../..");
  if (fs.existsSync(path.join(candidate, "package.json"))) {
    return candidate;
  }
  return process.cwd();
}

function isStandaloneDirectory(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, ".next", "required-server-files.json")) &&
    (fs.existsSync(path.join(dir, "server.js")) ||
      fs.existsSync(path.join(dir, "node_modules", "next")))
  );
}

/**
 * Resolves the packaged Next.js standalone root when running in production desktop/server mode.
 * Returns `null` in development mode or when no standalone build artifact is present.
 */
export function resolveStandaloneAppDir(projectRoot: string, dev: boolean): string | null {
  if (dev) {
    return null;
  }

  const explicit = process.env.PONELEPLAY_STANDALONE_DIR?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (
      isStandaloneDirectory(resolved) ||
      fs.existsSync(path.join(resolved, "server.js"))
    ) {
      return resolved;
    }
  }

  if (
    fs.existsSync(path.join(projectRoot, "server.js")) &&
    fs.existsSync(path.join(projectRoot, ".next", "required-server-files.json"))
  ) {
    return projectRoot;
  }

  const nestedStandalone = path.join(projectRoot, ".next", "standalone");
  if (
    isStandaloneDirectory(nestedStandalone) ||
    fs.existsSync(path.join(nestedStandalone, "server.js"))
  ) {
    return nestedStandalone;
  }

  return null;
}

function readStandaloneConfig(standaloneDir: string): Record<string, unknown> | undefined {
  const requiredFilesPath = path.join(standaloneDir, ".next", "required-server-files.json");
  if (!fs.existsSync(requiredFilesPath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(requiredFilesPath, "utf8")) as {
      config?: Record<string, unknown>;
    };
    return parsed.config;
  } catch {
    return undefined;
  }
}

function readPackageVersion(projectRoot: string): string {
  try {
    const pkgPath = path.join(projectRoot, "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback to default version
  }
  return "0.1.0";
}

function removeDbSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    try {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      // Ignore missing sidecar
    }
  }
}

function checkSqliteIntegrity(db: DatabaseSync): boolean {
  try {
    const row = db.prepare("PRAGMA integrity_check(1)").get() as
      | { integrity_check?: string }
      | undefined;
    return row?.integrity_check === "ok";
  } catch {
    return false;
  }
}

function isValidSqliteBackupFile(candidatePath: string): boolean {
  let probeDb: DatabaseSync | null = null;
  try {
    probeDb = new DatabaseSync(candidatePath, { readOnly: true, timeout: 1500 });
    return checkSqliteIntegrity(probeDb);
  } catch {
    return false;
  } finally {
    if (probeDb?.isOpen) {
      try {
        probeDb.close();
      } catch {
        // Ignore close error on probe DB
      }
    }
  }
}

/**
 * Opens `<dataDir>/poneleplay.db` and runs `PRAGMA integrity_check(1)`.
 * If the database fails integrity verification (or fails to open), quarantines it to
 * `poneleplay.db.corrupt-<timestamp>`, restores the newest valid backup from
 * `<dataDir>/backups/` if available, and reopens cleanly.
 */
export async function openAndVerifyLocalDb(dataDir: string): Promise<DatabaseSync> {
  const resolvedDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const dbPath = path.join(resolvedDir, "poneleplay.db");

  try {
    const db = getLocalDb(dbPath);
    if (checkSqliteIntegrity(db)) {
      return db;
    }
  } catch {
    // Fall through to quarantine & backup restore
  }

  closeLocalDb();

  if (fs.existsSync(dbPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const corruptPath = path.join(resolvedDir, `poneleplay.db.corrupt-${stamp}`);
    try {
      fs.renameSync(dbPath, corruptPath);
    } catch {
      fs.copyFileSync(dbPath, corruptPath);
      fs.rmSync(dbPath, { force: true });
    }
  }
  removeDbSidecars(dbPath);

  const backupsDir = path.join(resolvedDir, "backups");
  if (fs.existsSync(backupsDir)) {
    const candidates = fs
      .readdirSync(backupsDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          !entry.name.endsWith(".tmp") &&
          (entry.name.endsWith(".sqlite") || entry.name.endsWith(".db")),
      )
      .map((entry) => {
        const fullPath = path.join(backupsDir, entry.name);
        return {
          name: entry.name,
          fullPath,
          mtimeMs: fs.statSync(fullPath).mtimeMs,
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

    for (const candidate of candidates) {
      if (!isValidSqliteBackupFile(candidate.fullPath)) {
        continue;
      }
      const tmpRestorePath = path.join(
        resolvedDir,
        `.restore-${process.pid}-${Date.now()}.db.tmp`,
      );
      try {
        fs.copyFileSync(candidate.fullPath, tmpRestorePath);
        fs.renameSync(tmpRestorePath, dbPath);
        break;
      } catch {
        fs.rmSync(tmpRestorePath, { force: true });
      }
    }
  }

  return getLocalDb(dbPath);
}

function normalizeRole(raw: string | null): SyncRole {
  if (raw === "master" || raw === "tv" || raw === "lan-bridge") return raw;
  return "client";
}

function parseIncomingRequestUrl(req: http.IncomingMessage): URL | null {
  try {
    const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    const safeHost = rawHost || "localhost";
    return new URL(req.url || "/", `http://${safeHost}`);
  } catch {
    return null;
  }
}

function rejectUpgradeSocket(
  socket: net.Socket | import("node:stream").Duplex,
  statusLine = "HTTP/1.1 400 Bad Request",
): void {
  socket.on("error", () => {
    // Ignore socket errors while rejecting malformed upgrade
  });
  const timer = setTimeout(() => {
    if (!socket.destroyed) {
      socket.destroy();
    }
  }, 100);
  timer.unref();
  try {
    if (socket.writable) {
      socket.end(`${statusLine}\r\nConnection: close\r\n\r\n`, () => {
        clearTimeout(timer);
        if (!socket.destroyed) {
          socket.destroy();
        }
      });
      return;
    }
  } catch {
    // Fall through to destroy
  }
  clearTimeout(timer);
  if (!socket.destroyed) {
    socket.destroy();
  }
}

function extractRoomSlugFromUpgradeUrl(url: URL): {
  isWsRoute: boolean;
  slug: string | null;
  malformed: boolean;
} {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "ws") {
    return { isWsRoute: false, slug: null, malformed: false };
  }

  const querySlug = url.searchParams.get("slug")?.trim();
  if (parts[1] === "sync") {
    return { isWsRoute: true, slug: querySlug || "sync", malformed: false };
  }
  if (parts[1]) {
    try {
      const decoded = decodeURIComponent(parts[1]).trim();
      return {
        isWsRoute: true,
        slug: decoded || null,
        malformed: !decoded,
      };
    } catch {
      return { isWsRoute: true, slug: null, malformed: true };
    }
  }
  return {
    isWsRoute: true,
    slug: querySlug || null,
    malformed: !querySlug,
  };
}

function sendToSocket(ws: WebSocket, msg: SyncOutboundMessage): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Ignore transient send errors on closing sockets
  }
}

function broadcastRoom(
  room: LocalRoomRuntime,
  messages: SyncOutboundMessage[],
  exclude?: WebSocket,
): void {
  if (messages.length === 0) return;
  const payloads = messages.map((m) => JSON.stringify(m));
  for (const sock of room.sockets.keys()) {
    if (exclude && sock === exclude) continue;
    if (sock.readyState !== WebSocket.OPEN) continue;
    for (const raw of payloads) {
      try {
        sock.send(raw);
      } catch {
        // Ignore transient send errors
      }
    }
  }
}

function createRoomCoordinator(options: {
  getBaseHttpUrl: () => string;
  shouldHydrateFromLocalApi: () => boolean;
}) {
  const rooms = new Map<string, LocalRoomRuntime>();

  const getOrCreateRoom = (slug: string): LocalRoomRuntime => {
    let room = rooms.get(slug);
    if (!room) {
      room = {
        slug,
        engine: new SyncRoomEngine(slug),
        sockets: new Map(),
        barrierTimer: null,
        lastHydrateAtMs: 0,
      };
      rooms.set(slug, room);
    }
    return room;
  };

  const hydrateRoomFromLocalApi = async (
    room: LocalRoomRuntime,
    force: boolean,
  ): Promise<void> => {
    if (!options.shouldHydrateFromLocalApi()) return;
    const nowMs = Date.now();
    if (!force && nowMs - room.lastHydrateAtMs < 15_000) return;
    room.lastHydrateAtMs = nowMs;

    try {
      const res = await fetch(
        `${options.getBaseHttpUrl()}/api/tv/${encodeURIComponent(room.slug)}?internalSync=1`,
        { headers: { Accept: "application/json" } },
      );
      if (!res.ok) return;
      const data = (await res.json()) as Record<string, unknown>;
      if (!data?.ok) return;
      const snapshotMsg = room.engine.mergeExternalTvFeed(data, Date.now());
      broadcastRoom(room, [snapshotMsg]);
    } catch {
      // Non-fatal when local Next API isn't hydrated yet
    }
  };

  const scheduleBarrierTimeout = (
    room: LocalRoomRuntime,
    deadlineMs: number | null,
  ): void => {
    if (room.barrierTimer) {
      clearTimeout(room.barrierTimer);
      room.barrierTimer = null;
    }
    if (!deadlineMs) return;

    const delayMs = Math.max(10, deadlineMs - Date.now());
    room.barrierTimer = setTimeout(() => {
      room.barrierTimer = null;
      const released = room.engine.checkBarrierDeadline(Date.now());
      if (released.length > 0) {
        broadcastRoom(room, released);
      }
    }, delayMs);
  };

  const handleInboundMessage = (
    room: LocalRoomRuntime,
    ws: WebSocket,
    meta: LanClientMeta,
    msg: SyncInboundMessage,
  ): void => {
    const nowMs = Date.now();

    if (msg.type === "clock:ping") {
      sendToSocket(ws, {
        type: "clock:pong",
        clientSentMs: msg.clientSentMs,
        serverNowMs: nowMs,
      });
      return;
    }

    if (msg.type === "room:join") {
      const prevClientId = meta.clientId;
      const nextClientId =
        typeof msg.clientId === "string" && msg.clientId.trim()
          ? msg.clientId.trim()
          : prevClientId;

      if (nextClientId !== prevClientId) {
        const removalOutbound = room.engine.removeClient(prevClientId, nowMs);
        if (removalOutbound.some((m) => m.type === "sync:go") && room.barrierTimer) {
          clearTimeout(room.barrierTimer);
          room.barrierTimer = null;
        }
        if (removalOutbound.length > 0) {
          broadcastRoom(room, removalOutbound, ws);
        }
      }

      meta.role = msg.role || meta.role;
      meta.clientId = nextClientId;
      meta.deviceId = msg.deviceId ?? meta.deviceId;
      const presence = room.engine.upsertClient({
        ...meta,
        lanEndpoints: msg.lanEndpoints,
        directEnabled: msg.directEnabled,
      });
      sendToSocket(ws, {
        type: "room:snapshot",
        snapshot: room.engine.getSnapshot(nowMs),
        serverNowMs: nowMs,
      });
      broadcastRoom(room, [presence], ws);
      return;
    }

    if (msg.type === "state:refresh_request") {
      void hydrateRoomFromLocalApi(room, true);
      return;
    }

    if (msg.type === "playback:command") {
      const { outbound, nextAlarmMs } = room.engine.applyPlaybackCommand(
        msg.command,
        msg.payload || {},
        nowMs,
        { useBarrier: msg.useBarrier },
      );
      scheduleBarrierTimeout(room, nextAlarmMs);
      broadcastRoom(room, outbound);
      return;
    }

    if (msg.type === "sync:ready") {
      const clientId = msg.clientId || meta.clientId;
      const outbound = room.engine.markReady(msg.barrierId, clientId, nowMs);
      if (outbound.length > 0) {
        if (room.barrierTimer) {
          clearTimeout(room.barrierTimer);
          room.barrierTimer = null;
        }
        broadcastRoom(room, outbound);
      }
      return;
    }

    if (msg.type === "lan:announce") {
      const presence = room.engine.setClientLanEndpoints(
        meta.clientId,
        msg.lanEndpoints,
        nowMs,
      );
      if (presence) {
        broadcastRoom(room, [presence], ws);
      }
      return;
    }

    if (msg.type === "sync:progress") {
      const prevRev = room.engine.getSnapshot(nowMs).revision;
      const anchorMsg = room.engine.applyProgressReport(msg, nowMs);
      const nextRev = room.engine.getSnapshot(nowMs).revision;
      if (nextRev !== prevRev || msg.forceSeek) {
        broadcastRoom(room, [anchorMsg], ws);
      }
      return;
    }

    if (msg.type === "party:event") {
      broadcastRoom(
        room,
        [
          {
            type: "party:event",
            payload: msg.payload,
            serverNowMs: nowMs,
          },
        ],
        ws,
      );
      return;
    }

    if (msg.type === "room:snapshot_sync") {
      if (msg.anchor) {
        const outbound = room.engine.mergeExternalSnapshotSync(
          {
            tvFeed: msg.tvFeed,
            anchor: msg.anchor,
            forceSeek: msg.forceSeek,
            source: msg.source ?? "lan",
          },
          nowMs,
        );
        broadcastRoom(room, outbound, ws);
      } else if (msg.tvFeed) {
        const snapshotMsg = room.engine.mergeExternalTvFeed(msg.tvFeed, nowMs);
        broadcastRoom(room, [snapshotMsg], ws);
      }
      return;
    }

    if (msg.type === "rtc:signal") {
      const senderMeta = room.sockets.get(ws);
      if (!senderMeta) return;
      const outbound: SyncOutboundMessage = {
        type: "rtc:signal",
        fromClientId: senderMeta.clientId,
        fromRole: senderMeta.role,
        targetClientId: msg.targetClientId,
        channel: msg.channel,
        signalType: msg.signalType,
        sdp: msg.sdp,
        candidate: msg.candidate,
        directEnabled: msg.directEnabled,
        mediaActive: msg.mediaActive,
        serverNowMs: nowMs,
      };
      if (msg.targetClientId) {
        for (const [sock, peerMeta] of room.sockets.entries()) {
          if (sock === ws || sock.readyState !== WebSocket.OPEN) continue;
          if (peerMeta.clientId === msg.targetClientId) {
            sendToSocket(sock, outbound);
          }
        }
      } else {
        broadcastRoom(room, [outbound], ws);
      }
    }
  };

  const handleWsConnection = (ws: WebSocket, slug: string, url: URL): void => {
    const role = normalizeRole(url.searchParams.get("role"));
    const deviceId = url.searchParams.get("deviceId") || undefined;
    const clientId =
      url.searchParams.get("clientId")?.trim() ||
      `${role}-${Math.random().toString(36).slice(2, 10)}`;

    const room = getOrCreateRoom(slug);
    const nowMs = Date.now();
    const meta: LanClientMeta = {
      clientId,
      role,
      deviceId,
      slug,
      joinedAtMs: nowMs,
    };

    room.sockets.set(ws, meta);
    const presenceMsg = room.engine.upsertClient(meta);

    if (!room.engine.getSnapshot().tvFeed && options.shouldHydrateFromLocalApi()) {
      void hydrateRoomFromLocalApi(room, false);
    }

    sendToSocket(ws, {
      type: "room:snapshot",
      snapshot: room.engine.getSnapshot(nowMs),
      serverNowMs: nowMs,
    });
    broadcastRoom(room, [presenceMsg], ws);

    ws.on("message", (raw) => {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      if (text === "ping") {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send("pong");
        }
        return;
      }

      let parsed: SyncInboundMessage;
      try {
        parsed = JSON.parse(text) as SyncInboundMessage;
      } catch {
        return;
      }

      handleInboundMessage(room, ws, meta, parsed);
    });

    ws.on("close", () => {
      room.sockets.delete(ws);
      const outbound = room.engine.removeClient(meta.clientId, Date.now());
      broadcastRoom(room, outbound, ws);
      if (room.sockets.size === 0 && room.barrierTimer) {
        clearTimeout(room.barrierTimer);
        room.barrierTimer = null;
      }
    });

    ws.on("error", () => {
      room.sockets.delete(ws);
    });
  };

  const getRoomSummaries = () =>
    Array.from(rooms.values()).map((r) => ({
      slug: r.slug,
      revision: r.engine.getSnapshot().revision,
      presence: r.engine.getPresenceSummary(),
    }));

  const closeAllRooms = (): void => {
    for (const room of rooms.values()) {
      if (room.barrierTimer) {
        clearTimeout(room.barrierTimer);
        room.barrierTimer = null;
      }
      for (const sock of room.sockets.keys()) {
        try {
          sock.close(1001, "server_shutdown");
        } catch {
          try {
            sock.terminate();
          } catch {
            // Ignore socket termination error
          }
        }
      }
      room.sockets.clear();
    }
    rooms.clear();
  };

  const notifyRoom: LocalSyncNotifier = (
    slug: string,
    notifyOptions: CloudRoomNotifyOptions = {},
  ) => {
    const room = rooms.get(slug);
    if (!room) return;
    const nowMs = Date.now();
    if (notifyOptions.partyEvent) {
      broadcastRoom(room, [
        {
          type: "party:event",
          payload: notifyOptions.partyEvent,
          serverNowMs: nowMs,
        },
      ]);
    }
    if (notifyOptions.tvFeed) {
      const snapshotMsg = room.engine.mergeExternalTvFeed(notifyOptions.tvFeed, nowMs);
      broadcastRoom(room, [snapshotMsg]);
    } else if (notifyOptions.refreshFromOrigin !== false) {
      void hydrateRoomFromLocalApi(room, true);
    }
  };

  return {
    handleWsConnection,
    getRoomSummaries,
    notifyRoom,
    closeAllRooms,
  };
}

async function prepareNextApp(options: {
  projectRoot: string;
  dev: boolean;
  host: string;
  port: number;
  httpServer: http.Server;
}): Promise<{
  requestHandler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  upgradeHandler: (
    req: http.IncomingMessage,
    socket: net.Socket,
    head: Buffer,
  ) => Promise<void>;
  close: () => Promise<void>;
}> {
  const standaloneDir = resolveStandaloneAppDir(options.projectRoot, options.dev);
  const nextDir = standaloneDir ?? options.projectRoot;
  const standaloneConfig = standaloneDir ? readStandaloneConfig(standaloneDir) : undefined;

  if (standaloneConfig && !process.env.__NEXT_PRIVATE_STANDALONE_CONFIG) {
    process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(standaloneConfig);
  }

  let loadedNextMod: unknown;
  if (standaloneDir && fs.existsSync(path.join(standaloneDir, "node_modules", "next"))) {
    const reqFromStandalone = createRequire(path.join(standaloneDir, "package.json"));
    loadedNextMod = reqFromStandalone("next");
  } else {
    loadedNextMod = await import("next");
  }

  const nextMod = loadedNextMod as {
    default?: unknown;
  };
  const maybeDefault =
    typeof loadedNextMod === "function"
      ? (loadedNextMod as (opts: Record<string, unknown>) => unknown)
      : (nextMod.default as
          | ((opts: Record<string, unknown>) => unknown)
          | { default?: (opts: Record<string, unknown>) => unknown }
          | undefined);
  const createNextServer =
    typeof maybeDefault === "function" ? maybeDefault : maybeDefault?.default;

  if (typeof createNextServer !== "function") {
    throw new Error("Failed to resolve Next.js server factory");
  }

  const app = createNextServer({
    dev: options.dev,
    dir: nextDir,
    hostname: options.host,
    port: options.port,
    customServer: true,
    httpServer: options.httpServer,
    ...(standaloneConfig ? { conf: standaloneConfig } : {}),
  }) as {
    prepare: () => Promise<void>;
    getRequestHandler: () => (
      req: http.IncomingMessage,
      res: http.ServerResponse,
    ) => Promise<void>;
    getUpgradeHandler: () => (
      req: http.IncomingMessage,
      socket: net.Socket,
      head: Buffer,
    ) => Promise<void>;
    close?: () => Promise<void>;
  };

  await app.prepare();

  return {
    requestHandler: app.getRequestHandler(),
    upgradeHandler: app.getUpgradeHandler(),
    close: async () => {
      if (typeof app.close === "function") {
        await app.close();
      }
    },
  };
}

function stopBonjourCleanly(
  bonjour: BonjourLike | null,
  mdnsService: BonjourServiceHandle | null,
): Promise<void> {
  if (!bonjour && !mdnsService) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    const guardTimer = setTimeout(done, 450);
    guardTimer.unref();

    const finishAfterDestroy = () => {
      if (bonjour) {
        try {
          bonjour.destroy(() => {
            clearTimeout(guardTimer);
            done();
          });
          return;
        } catch {
          // Ignore destroy failure
        }
      }
      clearTimeout(guardTimer);
      done();
    };

    if (bonjour) {
      try {
        bonjour.unpublishAll(() => {
          finishAfterDestroy();
        });
        return;
      } catch {
        // Fall through to destroy
      }
    }

    finishAfterDestroy();
  });
}

function applyRuntimeEnvironment(
  port: number,
  lanIp: string,
  lanUrl: string,
): void {
  process.env.PORT = String(port);
  process.env.PONELEPLAY_LAN_PORT = String(port);
  process.env.NEXT_PUBLIC_LAN_HUB_PORT = String(port);
  process.env.PONELEPLAY_LAN_IP = lanIp;
  process.env.PONELEPLAY_LAN_URL = lanUrl;
}

/**
 * Starts the unified local server (SQLite + backups + trial license + session secret +
 * Next.js HTTP + WebSocket SyncRoomEngine + Bonjour `_poneleplay._tcp`) on a single port.
 */
export async function startLocalServer(
  options: StartLocalServerOptions = {},
): Promise<LocalServerHandle> {
  process.env.PONELEPLAY_RUNTIME = "local";
  process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = "local";

  if (options.dataDir) {
    process.env.PONELEPLAY_DATA_DIR = path.resolve(options.dataDir);
  }

  const dataDir = getLocalDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  // Preload/generate HMAC session secret before Next.js Edge middleware boots
  getSessionSecret();

  const db = await openAndVerifyLocalDb(dataDir);
  ensureDbSchemaReady(db);
  await rotateStartupBackups(dataDir, db, 5);
  initializeTrialIfNeeded(db, getMachineId());
  registerLocalLicensePolicyHook();

  const projectRoot = resolveProjectRoot(options.projectDir);
  const appVersion = readPackageVersion(projectRoot);
  const host = options.host ?? DEFAULT_HOST;
  const lanIp = pickPreferredLanIp();

  let actualPort: number;
  if (options.port === 0) {
    actualPort = 0;
  } else {
    const startPort = options.port ?? DEFAULT_START_PORT;
    const endPort =
      options.endPort ??
      (options.port !== undefined ? options.port + 10 : DEFAULT_END_PORT);
    actualPort = await findAvailablePort(startPort, endPort, host);
  }

  let lanUrl = `http://${lanIp}:${actualPort}`;
  if (actualPort > 0) {
    applyRuntimeEnvironment(actualPort, lanIp, lanUrl);
  }

  const enableNext = options.enableNext ?? !process.env.VITEST;
  const isDev =
    typeof options.dev === "boolean"
      ? options.dev
      : process.env.NODE_ENV !== "production";

  let mdnsPublished = false;
  let nextBridge: Awaited<ReturnType<typeof prepareNextApp>> | null = null;

  const roomCoordinator = createRoomCoordinator({
    getBaseHttpUrl: () => `http://127.0.0.1:${actualPort}`,
    shouldHydrateFromLocalApi: () => Boolean(nextBridge),
  });
  const globalNotifierHolder = globalThis as {
    __poneleplayLocalSyncNotifier?: LocalSyncNotifier;
  };
  globalNotifierHolder.__poneleplayLocalSyncNotifier = roomCoordinator.notifyRoom;

  const httpServer = http.createServer((req, res) => {
    const url = parseIncomingRequestUrl(req);
    if (!url) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad_request" }));
      return;
    }

    if (url.pathname === "/health") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store, max-age=0",
      });
      res.end(
        JSON.stringify({
          ok: true,
          service: "poneleplay-local",
          runtime: "local",
          port: actualPort,
          lanIp,
          lanUrl,
          mdnsPublished,
          rooms: roomCoordinator.getRoomSummaries(),
          timestamp: Date.now(),
        }),
      );
      return;
    }

    if (nextBridge) {
      void nextBridge.requestHandler(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : "internal_error",
            }),
          );
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });

  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = parseIncomingRequestUrl(req);
    if (!url) {
      rejectUpgradeSocket(socket);
      return;
    }

    const wsTarget = extractRoomSlugFromUpgradeUrl(url);
    if (wsTarget.isWsRoute) {
      if (wsTarget.malformed || !wsTarget.slug) {
        rejectUpgradeSocket(socket);
        return;
      }
      const slug = wsTarget.slug;
      wss.handleUpgrade(req, socket, head, (ws) => {
        roomCoordinator.handleWsConnection(ws, slug, url);
      });
      return;
    }

    if (nextBridge) {
      void nextBridge.upgradeHandler(req, socket as net.Socket, head).catch(() => {
        socket.destroy();
      });
      return;
    }

    socket.destroy();
  });

  if (actualPort > 0 && enableNext) {
    nextBridge = await prepareNextApp({
      projectRoot,
      dev: isDev,
      host,
      port: actualPort,
      httpServer,
    });
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off("error", onError);
      reject(err);
    };
    httpServer.once("error", onError);
    httpServer.listen(actualPort, host, () => {
      httpServer.off("error", onError);
      const addr = httpServer.address();
      if (addr && typeof addr === "object") {
        actualPort = addr.port;
      }
      resolve();
    });
  });

  lanUrl = `http://${lanIp}:${actualPort}`;
  applyRuntimeEnvironment(actualPort, lanIp, lanUrl);

  if (actualPort > 0 && options.port === 0 && enableNext && !nextBridge) {
    nextBridge = await prepareNextApp({
      projectRoot,
      dev: isDev,
      host,
      port: actualPort,
      httpServer,
    });
  }

  let bonjour: BonjourLike | null = null;
  let mdnsService: BonjourServiceHandle | null = null;
  if (options.enableMdns !== false) {
    try {
      bonjour = options.bonjourFactory
        ? options.bonjourFactory()
        : (new Bonjour({}, () => {
            // Swallow async mDNS socket errors on restricted interfaces
          }) as unknown as BonjourLike);

      const safeHost = os.hostname().replace(/[^a-zA-Z0-9-]/g, "").slice(0, 20) || "local";
      mdnsService = bonjour.publish({
        name: `PonelePlay-${safeHost}-${actualPort}`,
        type: "poneleplay",
        protocol: "tcp",
        port: actualPort,
        txt: {
          mode: "local",
          version: appVersion,
          port: String(actualPort),
        },
      });
      mdnsService.on?.("error", () => {
        // Ignore mDNS service emitter error
      });
      mdnsPublished = true;
    } catch {
      mdnsPublished = false;
    }
  }

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      if (globalNotifierHolder.__poneleplayLocalSyncNotifier === roomCoordinator.notifyRoom) {
        delete globalNotifierHolder.__poneleplayLocalSyncNotifier;
      }
      mdnsPublished = false;
      const activeBonjour = bonjour;
      const activeMdnsService = mdnsService;
      bonjour = null;
      mdnsService = null;
      await stopBonjourCleanly(activeBonjour, activeMdnsService);

      roomCoordinator.closeAllRooms();
      await new Promise<void>((resolve) => wss.close(() => resolve()));

      if (nextBridge) {
        try {
          await nextBridge.close();
        } catch {
          // Ignore Next.js close failure
        }
        nextBridge = null;
      }

      if (httpServer.listening) {
        httpServer.closeIdleConnections?.();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            httpServer.closeAllConnections?.();
            resolve();
          }, 500);
          timer.unref();
          httpServer.close(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }

      closeLocalDb();
    })();

    return shutdownPromise;
  };

  return {
    port: actualPort,
    lanIp,
    lanUrl,
    shutdown,
  };
}

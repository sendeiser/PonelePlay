// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { failOnReopenState } = vi.hoisted(() => ({
  failOnReopenState: { shouldFailOnce: false, initialDb: null as unknown },
}));

vi.mock("../db/rpc-schema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/rpc-schema")>();
  return {
    ...actual,
    ensureDbSchemaReady: (db: import("node:sqlite").DatabaseSync) => {
      if (
        failOnReopenState.shouldFailOnce &&
        failOnReopenState.initialDb &&
        db !== failOnReopenState.initialDb
      ) {
        failOnReopenState.shouldFailOnce = false;
        throw new Error("Simulated incompatible schema during reopen");
      }
      return actual.ensureDbSchemaReady(db);
    },
  };
});

import { closeLocalDb, getLocalDb } from "../db/connection";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import { setupInitialOwnerAndVenue } from "../auth/local-auth-service";
import {
  createSessionPayload,
  LOCAL_SESSION_COOKIE_NAME,
  signSessionToken,
} from "../auth/session";
import { executeLocalRpc } from "../db/rpcs";
import { GET as localRuntimeInfoGet } from "../../../app/api/local/runtime-info/route";
import {
  GET as localBackupGet,
  POST as localBackupPost,
} from "../../../app/api/local/backup/route";
import { shouldMountCabinaYoutubeIframe } from "../../../components/panel/panel-audio-engine";

const SQLITE_MAGIC_BYTES = Buffer.from("SQLite format 3\0", "ascii");

describe("Task 6: /api/local/backup, runtime-info lanUrl, and Cabina TV_ONLY optimization", () => {
  let tempDir: string;
  const originalRuntime = process.env.PONELEPLAY_RUNTIME;
  const originalPublicRuntime = process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
  const originalDataDir = process.env.PONELEPLAY_DATA_DIR;
  const originalSessionSecret = process.env.PONELEPLAY_SESSION_SECRET;
  const originalPort = process.env.PORT;
  const originalLanUrl = process.env.PONELEPLAY_LAN_URL;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-backup-"));
    process.env.PONELEPLAY_DATA_DIR = tempDir;
    process.env.PONELEPLAY_RUNTIME = "local";
    process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = "local";
    delete process.env.PONELEPLAY_SESSION_SECRET;
    delete process.env.PONELEPLAY_LAN_URL;
  });

  afterEach(() => {
    failOnReopenState.shouldFailOnce = false;
    failOnReopenState.initialDb = null;
    closeLocalDb();

    const restore = (key: string, val: string | undefined) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restore("PONELEPLAY_RUNTIME", originalRuntime);
    restore("NEXT_PUBLIC_PONELEPLAY_RUNTIME", originalPublicRuntime);
    restore("PONELEPLAY_DATA_DIR", originalDataDir);
    restore("PONELEPLAY_SESSION_SECRET", originalSessionSecret);
    restore("PORT", originalPort);
    restore("PONELEPLAY_LAN_URL", originalLanUrl);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function seedOwnerAndStaff() {
    const db = getLocalDb();
    ensureDbSchemaReady(db);
    const setup = await setupInitialOwnerAndVenue(
      {
        venueName: "Bar Backup Test",
        email: "owner@backuptest.com",
        password: "password123",
      },
      db,
    );

    const staffRes = executeLocalRpc(
      db,
      "owner_create_staff",
      { p_venue_id: setup.venueId, p_name: "Mozo Uno", p_pin: "482910" },
      { ownerId: setup.userId },
    );
    const staffId = (staffRes.data as { staffId: string }).staffId;
    expect(staffId).toBeTruthy();

    const ownerToken = signSessionToken(
      createSessionPayload({
        userId: setup.userId,
        venueId: setup.venueId,
        role: "owner",
        email: setup.email,
      }),
    );
    const staffToken = signSessionToken(
      createSessionPayload({
        userId: staffId,
        venueId: setup.venueId,
        role: "staff",
        name: "Mozo Uno",
      }),
    );

    return {
      db,
      setup,
      ownerCookie: `${LOCAL_SESSION_COOKIE_NAME}=${ownerToken}`,
      staffCookie: `${LOCAL_SESSION_COOKIE_NAME}=${staffToken}`,
    };
  }

  it("returns 404 on /api/local/backup when runtime is not local", async () => {
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;

    const getRes = await localBackupGet(
      new NextRequest("http://localhost:3000/api/local/backup"),
    );
    expect(getRes.status).toBe(404);

    const postRes = await localBackupPost(
      new NextRequest("http://localhost:3000/api/local/backup", {
        method: "POST",
        body: Buffer.from("invalid"),
      }),
    );
    expect(postRes.status).toBe(404);
  });

  it("enforces owner authentication (401 unauthenticated, 403 staff) on GET and POST /api/local/backup", async () => {
    const { staffCookie } = await seedOwnerAndStaff();

    // Unauthenticated GET -> 401
    const unauthGet = await localBackupGet(
      new NextRequest("http://localhost:3000/api/local/backup"),
    );
    expect(unauthGet.status).toBe(401);

    // Invalid cookie GET -> 401
    const badCookieGet = await localBackupGet(
      new NextRequest("http://localhost:3000/api/local/backup", {
        headers: { cookie: `${LOCAL_SESSION_COOKIE_NAME}=tampered.token` },
      }),
    );
    expect(badCookieGet.status).toBe(401);

    // Staff GET -> 403
    const staffGet = await localBackupGet(
      new NextRequest("http://localhost:3000/api/local/backup", {
        headers: { cookie: staffCookie },
      }),
    );
    expect(staffGet.status).toBe(403);

    // Unauthenticated POST -> 401
    const unauthPost = await localBackupPost(
      new NextRequest("http://localhost:3000/api/local/backup", {
        method: "POST",
        body: Buffer.from("anything"),
      }),
    );
    expect(unauthPost.status).toBe(401);

    // Staff POST -> 403
    const staffPost = await localBackupPost(
      new NextRequest("http://localhost:3000/api/local/backup", {
        method: "POST",
        headers: { cookie: staffCookie },
        body: Buffer.from("anything"),
      }),
    );
    expect(staffPost.status).toBe(403);
  });

  it("GET /api/local/backup returns valid SQLite bytes for authenticated owner", async () => {
    const { ownerCookie, setup } = await seedOwnerAndStaff();

    const res = await localBackupGet(
      new NextRequest("http://localhost:3000/api/local/backup", {
        headers: { cookie: ownerCookie },
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-sqlite3");
    expect(res.headers.get("content-disposition")).toContain("poneleplay-backup.sqlite");

    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBeGreaterThanOrEqual(4096);
    expect(bytes.subarray(0, 16).equals(SQLITE_MAGIC_BYTES)).toBe(true);

    // Verify downloaded file is a readable SQLite DB containing the seeded venue
    const probePath = path.join(tempDir, "downloaded-probe.sqlite");
    fs.writeFileSync(probePath, bytes);
    const probeDb = new DatabaseSync(probePath);
    try {
      const venueRow = probeDb
        .prepare("SELECT slug, name FROM venues WHERE id = ?")
        .get(setup.venueId) as { slug: string; name: string } | undefined;
      expect(venueRow?.slug).toBe("bar-backup-test");
      expect(venueRow?.name).toBe("Bar Backup Test");
    } finally {
      probeDb.close();
    }
  });

  it("POST /api/local/backup rejects corrupt/non-SQLite files with 400 without touching active DB", async () => {
    const { ownerCookie, db, setup } = await seedOwnerAndStaff();

    // 1. Plain text / invalid magic header
    const badForm = new FormData();
    badForm.append(
      "file",
      new Blob([Buffer.from("NOT_A_SQLITE_FILE_AT_ALL_1234567890")], {
        type: "application/octet-stream",
      }),
      "corrupt.sqlite",
    );

    const badRes1 = await localBackupPost(
      new NextRequest("http://localhost:3000/api/local/backup", {
        method: "POST",
        headers: { cookie: ownerCookie },
        body: badForm,
      }),
    );
    expect(badRes1.status).toBe(400);

    // 2. Spoofed 16-byte SQLite header with corrupt payload
    const spoofed = Buffer.concat([SQLITE_MAGIC_BYTES, Buffer.alloc(512, 0xff)]);
    const badRes2 = await localBackupPost(
      new NextRequest("http://localhost:3000/api/local/backup", {
        method: "POST",
        headers: {
          cookie: ownerCookie,
          "content-type": "application/x-sqlite3",
        },
        body: spoofed,
      }),
    );
    expect(badRes2.status).toBe(400);

    // Active DB must still be completely intact
    const venueRow = db
      .prepare("SELECT name FROM venues WHERE id = ?")
      .get(setup.venueId) as { name: string } | undefined;
    expect(venueRow?.name).toBe("Bar Backup Test");
  });

  it("POST /api/local/backup rejects valid-header incompatible SQLite DB (400) and rolls back from safety backup if reopen fails", async () => {
    const { ownerCookie, db, setup } = await seedOwnerAndStaff();

    // 1. Valid SQLite file with unrelated schema -> rejected with 400 before closing active DB
    const unrelatedPath = path.join(tempDir, "unrelated.sqlite");
    const unrelatedDb = new DatabaseSync(unrelatedPath);
    try {
      unrelatedDb.exec("CREATE TABLE unrelated_notes (id INTEGER PRIMARY KEY, body TEXT);");
      unrelatedDb.prepare("INSERT INTO unrelated_notes (body) VALUES (?)").run("hello");
    } finally {
      unrelatedDb.close();
    }
    const unrelatedBytes = fs.readFileSync(unrelatedPath);

    const unrelatedForm = new FormData();
    unrelatedForm.append(
      "file",
      new Blob([unrelatedBytes], { type: "application/x-sqlite3" }),
      "unrelated.sqlite",
    );
    const incompatibleRes = await localBackupPost(
      new NextRequest("http://localhost:3000/api/local/backup", {
        method: "POST",
        headers: { cookie: ownerCookie },
        body: unrelatedForm,
      }),
    );
    expect(incompatibleRes.status).toBe(400);

    const activeCheck1 = db
      .prepare("SELECT name FROM venues WHERE id = ?")
      .get(setup.venueId) as { name: string } | undefined;
    expect(activeCheck1?.name).toBe("Bar Backup Test");

    // 2. Valid compatible SQLite backup, but reopen/ensureDbSchemaReady throws -> must roll back from safetyPath!
    const exportRes = await localBackupGet(
      new NextRequest("http://localhost:3000/api/local/backup", {
        headers: { cookie: ownerCookie },
      }),
    );
    expect(exportRes.status).toBe(200);
    const candidateBytes = Buffer.from(await exportRes.arrayBuffer());

    // Mutate candidate backup on disk so we can prove rollback restored the active DB (not candidate)
    const candidatePath = path.join(tempDir, "candidate-mutated.sqlite");
    fs.writeFileSync(candidatePath, candidateBytes);
    const candidateDb = new DatabaseSync(candidatePath);
    try {
      candidateDb
        .prepare("UPDATE venues SET name = ? WHERE id = ?")
        .run("Candidate Que No Debe Quedar", setup.venueId);
    } finally {
      candidateDb.close();
    }
    const mutatedCandidateBytes = fs.readFileSync(candidatePath);

    failOnReopenState.initialDb = db;
    failOnReopenState.shouldFailOnce = true;

    const rollbackForm = new FormData();
    rollbackForm.append(
      "file",
      new Blob([mutatedCandidateBytes], { type: "application/x-sqlite3" }),
      "candidate.sqlite",
    );
    const failedReopenRes = await localBackupPost(
      new NextRequest("http://localhost:3000/api/local/backup", {
        method: "POST",
        headers: { cookie: ownerCookie },
        body: rollbackForm,
      }),
    );
    expect(failedReopenRes.status).toBe(500);

    // Active DB must have been rolled back from safetyPath to "Bar Backup Test"
    const recoveredDb = getLocalDb();
    const rolledBackRow = recoveredDb
      .prepare("SELECT name FROM venues WHERE id = ?")
      .get(setup.venueId) as { name: string } | undefined;
    expect(rolledBackRow?.name).toBe("Bar Backup Test");
  });

  it("POST /api/local/backup creates pre-restore safety backup and atomically replaces active DB", async () => {
    const { ownerCookie, db, setup } = await seedOwnerAndStaff();

    // Take backup before mutation
    const exportRes = await localBackupGet(
      new NextRequest("http://localhost:3000/api/local/backup", {
        headers: { cookie: ownerCookie },
      }),
    );
    expect(exportRes.status).toBe(200);
    const backupBytes = Buffer.from(await exportRes.arrayBuffer());

    // Mutate active DB after backup
    db.prepare("UPDATE venues SET name = ? WHERE id = ?").run("Nombre Modificado", setup.venueId);
    const modified = db
      .prepare("SELECT name FROM venues WHERE id = ?")
      .get(setup.venueId) as { name: string };
    expect(modified.name).toBe("Nombre Modificado");

    // Restore via multipart/form-data upload
    const form = new FormData();
    form.append(
      "file",
      new Blob([backupBytes], { type: "application/x-sqlite3" }),
      "poneleplay-backup.sqlite",
    );

    const restoreRes = await localBackupPost(
      new NextRequest("http://localhost:3000/api/local/backup", {
        method: "POST",
        headers: { cookie: ownerCookie },
        body: form,
      }),
    );
    expect(restoreRes.status).toBe(200);
    const restoreJson = (await restoreRes.json()) as { ok: boolean; safetyBackup?: string };
    expect(restoreJson.ok).toBe(true);
    expect(restoreJson.safetyBackup).toBeTruthy();

    // Verify safety backup exists in <dataDir>/backups/
    const backupsDir = path.join(tempDir, "backups");
    expect(fs.existsSync(backupsDir)).toBe(true);
    const safetyFiles = fs
      .readdirSync(backupsDir)
      .filter((name) => name.startsWith("pre-restore-") && name.endsWith(".sqlite"));
    expect(safetyFiles.length).toBeGreaterThanOrEqual(1);

    // Verify active DB was reopened and restored to original pre-mutation state
    const activeDb = getLocalDb();
    const restoredRow = activeDb
      .prepare("SELECT name FROM venues WHERE id = ?")
      .get(setup.venueId) as { name: string } | undefined;
    expect(restoredRow?.name).toBe("Bar Backup Test");
  });

  it("GET /api/local/runtime-info includes lanUrl and port for LanQrCard", async () => {
    await seedOwnerAndStaff();
    process.env.PORT = "3042";

    const res = await localRuntimeInfoGet();
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      runtime: string;
      port: number;
      lanIp: string;
      lanUrl: string;
      lanHosts: string[];
    };
    expect(json.ok).toBe(true);
    expect(json.runtime).toBe("local");
    expect(json.port).toBe(3042);
    expect(json.lanUrl).toMatch(/^http:\/\/[^:]+:3042$/);
  });

  it("shouldMountCabinaYoutubeIframe skips heavy YouTube iframe in local TV_ONLY mode", () => {
    expect(shouldMountCabinaYoutubeIframe("TV_ONLY", true)).toBe(false);
    expect(shouldMountCabinaYoutubeIframe("CABINA_ONLY", true)).toBe(true);
    expect(shouldMountCabinaYoutubeIframe("BOTH", true)).toBe(true);
    expect(shouldMountCabinaYoutubeIframe("TV_ONLY", false)).toBe(true);
    expect(shouldMountCabinaYoutubeIframe("CABINA_ONLY", false)).toBe(true);
  });

  it("closeLocalDb() checkpoints and truncates the WAL file before closing", async () => {
    const { db, setup } = await seedOwnerAndStaff();
    for (let i = 0; i < 20; i += 1) {
      db.prepare("UPDATE venues SET name = ? WHERE id = ?").run(`Bar WAL ${i}`, setup.venueId);
    }

    const walPath = path.join(tempDir, "poneleplay.db-wal");
    closeLocalDb();

    // After PRAGMA wal_checkpoint(TRUNCATE) + close, WAL file is either absent or 0 bytes
    if (fs.existsSync(walPath)) {
      expect(fs.statSync(walPath).size).toBe(0);
    }

    // Reopening confirms writes were checkpointed durably into main db file
    const reopened = getLocalDb();
    const row = reopened
      .prepare("SELECT name FROM venues WHERE id = ?")
      .get(setup.venueId) as { name: string } | undefined;
    expect(row?.name).toBe("Bar WAL 19");
  });
});

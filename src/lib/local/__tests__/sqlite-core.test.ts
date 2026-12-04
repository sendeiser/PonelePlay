// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLocalRuntime, getLocalDataDir } from "../runtime";
import { closeLocalDb, getLocalDb, runInTransaction } from "../db/connection";
import { ensureLocalSchema } from "../db/schema";
import { createHotBackup, rotateStartupBackups } from "../db/backup";

const EXPECTED_TABLES = [
  "fallback_tracks",
  "local_license_state",
  "local_lyrics_cache",
  "local_users",
  "local_yt_cache",
  "night_sessions",
  "player_devices",
  "playlist_tracks",
  "queue_items",
  "schema_migrations",
  "tracks",
  "tv_pairing_codes",
  "venue_playback_state",
  "venue_playlists",
  "venue_settings",
  "venues",
  "votes",
].sort();

describe("local SQLite core (runtime, connection, schema, backup)", () => {
  let tempDir: string;
  const originalRuntime = process.env.PONELEPLAY_RUNTIME;
  const originalDataDir = process.env.PONELEPLAY_DATA_DIR;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-sqlite-"));
    delete process.env.PONELEPLAY_RUNTIME;
    process.env.PONELEPLAY_DATA_DIR = tempDir;
  });

  afterEach(() => {
    closeLocalDb();
    if (originalRuntime === undefined) {
      delete process.env.PONELEPLAY_RUNTIME;
    } else {
      process.env.PONELEPLAY_RUNTIME = originalRuntime;
    }
    if (originalDataDir === undefined) {
      delete process.env.PONELEPLAY_DATA_DIR;
    } else {
      process.env.PONELEPLAY_DATA_DIR = originalDataDir;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("isLocalRuntime() returns true only when PONELEPLAY_RUNTIME === 'local'", () => {
    expect(isLocalRuntime()).toBe(false);

    process.env.PONELEPLAY_RUNTIME = "cloud";
    expect(isLocalRuntime()).toBe(false);

    process.env.PONELEPLAY_RUNTIME = "LOCAL";
    expect(isLocalRuntime()).toBe(false);

    process.env.PONELEPLAY_RUNTIME = "local";
    expect(isLocalRuntime()).toBe(true);
  });

  it("getLocalDataDir() uses PONELEPLAY_DATA_DIR or defaults to ~/.poneleplay", () => {
    expect(getLocalDataDir()).toBe(path.resolve(tempDir));

    delete process.env.PONELEPLAY_DATA_DIR;
    expect(getLocalDataDir()).toBe(path.join(os.homedir(), ".poneleplay"));

    process.env.PONELEPLAY_DATA_DIR = "   ";
    expect(getLocalDataDir()).toBe(path.join(os.homedir(), ".poneleplay"));
  });

  it("getLocalDb() configures WAL, synchronous NORMAL, foreign_keys ON and busy_timeout >= 5000", () => {
    const db = getLocalDb();
    expect(db.isOpen).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "poneleplay.db"))).toBe(true);

    const journalRow = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    const timeoutRow = db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
    const syncRow = db.prepare("PRAGMA synchronous").get() as { synchronous: number };

    expect(journalRow.journal_mode.toLowerCase()).toBe("wal");
    expect(fkRow.foreign_keys).toBe(1);
    expect(timeoutRow.timeout).toBeGreaterThanOrEqual(5000);
    expect(syncRow.synchronous).toBe(1);

    // Same path returns singleton instance
    expect(getLocalDb() === db).toBe(true);

    // Switching paths or closing & reopening works cleanly without leaking locks
    const altPath = path.join(tempDir, "nested", "alt.db");
    const db2 = getLocalDb(altPath);
    expect(db.isOpen).toBe(false);
    expect(db2 === db).toBe(false);
    expect(db2.isOpen).toBe(true);
    expect(db2.location()).toBe(altPath);
    expect(fs.existsSync(altPath)).toBe(true);

    closeLocalDb();
    expect(db2.isOpen).toBe(false);

    // Reopening after closeLocalDb() gives a fresh open handle
    const db3 = getLocalDb(altPath);
    expect(db3.isOpen).toBe(true);
  });

  it("ensureLocalSchema(db) creates exactly the 17 spec tables with aligned columns and is idempotent", () => {
    const db = getLocalDb();
    ensureLocalSchema(db);

    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const tableNames = tableRows.map((r) => r.name);

    expect(tableNames).toEqual(EXPECTED_TABLES);
    expect(tableNames).toHaveLength(17);

    // Verify key mirrored Supabase columns exist
    const trackCols = (db.prepare("PRAGMA table_info(tracks)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(trackCols).toEqual(
      expect.arrayContaining([
        "id",
        "venue_id",
        "source",
        "title",
        "artist",
        "duration_seconds",
        "thumbnail_url",
        "youtube_video_id",
        "storage_path",
        "spotify_uri",
        "is_explicit",
        "status",
        "dedupe_key",
      ]),
    );

    const settingsCols = (
      db.prepare("PRAGMA table_info(venue_settings)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(settingsCols).toEqual(
      expect.arrayContaining([
        "venue_id",
        "explicit_filter_enabled",
        "explicit_keywords",
        "max_queue_size",
        "voting_round_seconds",
        "voting_rounds_enabled",
        "voting_mode",
        "venue_type",
        "party_mode",
        "audio_routing",
      ]),
    );

    const playbackCols = (
      db.prepare("PRAGMA table_info(venue_playback_state)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(playbackCols).toEqual(
      expect.arrayContaining([
        "venue_id",
        "is_paused",
        "volume",
        "is_muted",
        "karaoke_mode",
        "audio_routing",
        "current_track",
        "command_seq",
      ]),
    );

    // Verify foreign key enforcement on schema tables
    expect(() => {
      db.prepare("INSERT INTO venue_settings (venue_id) VALUES (?)").run("missing-venue");
    }).toThrow();

    // Insert sample row and verify idempotency on second ensureLocalSchema call
    db.prepare("INSERT INTO venues (id, owner_id, name, slug) VALUES (?, ?, ?, ?)").run(
      "v1",
      "u1",
      "Bar Test",
      "bar-test",
    );

    expect(() => ensureLocalSchema(db)).not.toThrow();

    const venueRow = db.prepare("SELECT name FROM venues WHERE id = ?").get("v1") as {
      name: string;
    };
    expect(venueRow.name).toBe("Bar Test");

    const migrations = db.prepare("SELECT version FROM schema_migrations").all() as Array<{
      version: number;
    }>;
    expect(migrations).toEqual([{ version: 1 }]);

    const userVersionRow = db.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(userVersionRow.user_version).toBe(1);
  });

  it("runInTransaction() commits on success and rolls back automatically on error", () => {
    const db = getLocalDb();
    ensureLocalSchema(db);

    const result = runInTransaction(db, () => {
      db.prepare("INSERT INTO venues (id, owner_id, name, slug) VALUES (?, ?, ?, ?)").run(
        "v-commit",
        "u1",
        "Venue Commit",
        "venue-commit",
      );
      return "ok";
    });
    expect(result).toBe("ok");
    expect(
      (db.prepare("SELECT count(*) AS c FROM venues WHERE id = ?").get("v-commit") as { c: number })
        .c,
    ).toBe(1);

    expect(() =>
      runInTransaction(db, () => {
        db.prepare("INSERT INTO venues (id, owner_id, name, slug) VALUES (?, ?, ?, ?)").run(
          "v-rollback",
          "u1",
          "Venue Rollback",
          "venue-rollback",
        );
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(
      (
        db.prepare("SELECT count(*) AS c FROM venues WHERE id = ?").get("v-rollback") as {
          c: number;
        }
      ).c,
    ).toBe(0);
    expect(db.isTransaction).toBe(false);

    // Nested transaction uses savepoint so caught inner failure only rolls back inner work
    runInTransaction(db, () => {
      db.prepare("INSERT INTO venues (id, owner_id, name, slug) VALUES (?, ?, ?, ?)").run(
        "v-outer",
        "u1",
        "Venue Outer",
        "venue-outer",
      );
      try {
        runInTransaction(db, () => {
          db.prepare("INSERT INTO venues (id, owner_id, name, slug) VALUES (?, ?, ?, ?)").run(
            "v-inner-fail",
            "u1",
            "Venue Inner",
            "venue-inner",
          );
          throw new Error("inner-boom");
        });
      } catch {
        // Expected inner failure
      }
    });

    expect(
      (db.prepare("SELECT count(*) AS c FROM venues WHERE id = ?").get("v-outer") as { c: number })
        .c,
    ).toBe(1);
    expect(
      (
        db.prepare("SELECT count(*) AS c FROM venues WHERE id = ?").get("v-inner-fail") as {
          c: number;
        }
      ).c,
    ).toBe(0);
  });

  it("createHotBackup() creates an independently readable SQLite file while WAL has uncheckpointed data", async () => {
    const db = getLocalDb();
    ensureLocalSchema(db);

    // Open a concurrent WAL reader so SQLite cannot passively truncate the WAL
    const reader = new DatabaseSync(path.join(tempDir, "poneleplay.db"), { readOnly: true });
    try {
      reader.prepare("SELECT count(*) AS c FROM venues").get();

      runInTransaction(db, () => {
        db.prepare("INSERT INTO venues (id, owner_id, name, slug) VALUES (?, ?, ?, ?)").run(
          "v-wal",
          "u1",
          "Wal Bar",
          "wal-bar",
        );
        db.prepare(
          "INSERT INTO tracks (id, venue_id, source, title, artist, youtube_video_id, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run("t-wal", "v-wal", "youtube", "Song WAL", "Artist", "abc12345678", "yt:abc12345678");
      });

      const backupPath = path.join(tempDir, "backups", "manual-hot-backup.sqlite");
      const returnedPath = await createHotBackup(db, backupPath);

      expect(returnedPath).toBe(path.resolve(backupPath));
      expect(fs.existsSync(backupPath)).toBe(true);

      // No leftover .tmp files
      const backupDirFiles = fs.readdirSync(path.dirname(backupPath));
      expect(backupDirFiles.some((f) => f.endsWith(".tmp"))).toBe(false);

      // Independently open and verify backup integrity & uncheckpointed WAL contents
      const verifyDb = new DatabaseSync(backupPath, { readOnly: true });
      try {
        const integrity = verifyDb.prepare("PRAGMA integrity_check").get() as {
          integrity_check: string;
        };
        expect(integrity.integrity_check).toBe("ok");

        const track = verifyDb.prepare("SELECT title, youtube_video_id FROM tracks WHERE id = ?").get(
          "t-wal",
        ) as { title: string; youtube_video_id: string };
        expect(track).toEqual({ title: "Song WAL", youtube_video_id: "abc12345678" });
      } finally {
        verifyDb.close();
      }
    } finally {
      reader.close();
    }
  });

  it("rotateStartupBackups(dir, db, 5) keeps at most 5 backup files in <dataDir>/backups/", async () => {
    const db = getLocalDb();
    ensureLocalSchema(db);

    db.prepare("INSERT INTO venues (id, owner_id, name, slug) VALUES (?, ?, ?, ?)").run(
      "v-rot",
      "u1",
      "Rotate Bar",
      "rotate-bar",
    );

    let lastBackup = "";
    for (let i = 0; i < 7; i += 1) {
      lastBackup = await rotateStartupBackups(tempDir, db, 5);
    }

    const backupsDir = path.join(tempDir, "backups");
    const files = fs.readdirSync(backupsDir);
    expect(files).toHaveLength(5);
    expect(files).toContain(path.basename(lastBackup));

    const verifyDb = new DatabaseSync(lastBackup, { readOnly: true });
    try {
      const row = verifyDb.prepare("SELECT slug FROM venues WHERE id = ?").get("v-rot") as {
        slug: string;
      };
      expect(row.slug).toBe("rotate-bar");
    } finally {
      verifyDb.close();
    }
  });
});

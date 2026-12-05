import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getLocalDataDir } from "../runtime";

const BUSY_TIMEOUT_MS = 5000;

let singletonDb: DatabaseSync | null = null;
let singletonPath: string | null = null;
let savepointSeq = 0;

function resolveDbPath(dbPath?: string): string {
  if (dbPath !== undefined) {
    const trimmed = dbPath.trim();
    if (trimmed === ":memory:") {
      return ":memory:";
    }
    return path.resolve(trimmed);
  }
  return path.join(getLocalDataDir(), "poneleplay.db");
}

function applyConnectionPragmas(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
    PRAGMA foreign_keys = ON;
  `);
}

/**
 * Returns the singleton SQLite connection configured with WAL mode, busy_timeout=5000,
 * synchronous=NORMAL, and foreign_keys=ON. Safely switches connections if target path changes.
 */
export function getLocalDb(dbPath?: string): DatabaseSync {
  const targetPath = resolveDbPath(dbPath);

  if (singletonDb) {
    if (!singletonDb.isOpen) {
      singletonDb = null;
      singletonPath = null;
    } else if (singletonPath === targetPath) {
      return singletonDb;
    } else {
      closeLocalDb();
    }
  }

  if (targetPath !== ":memory:") {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }

  const db = new DatabaseSync(targetPath, {
    timeout: BUSY_TIMEOUT_MS,
    enableForeignKeyConstraints: true,
  });

  try {
    applyConnectionPragmas(db);
  } catch (err) {
    if (db.isOpen) {
      try {
        db.close();
      } catch {
        // Ignore close error while propagating pragma failure
      }
    }
    throw err;
  }

  singletonDb = db;
  singletonPath = targetPath;
  return db;
}

/**
 * Closes the active singleton SQLite connection if open, releasing Windows file locks.
 */
export function closeLocalDb(): void {
  if (!singletonDb) {
    singletonPath = null;
    return;
  }

  const db = singletonDb;
  singletonDb = null;
  singletonPath = null;

  if (db.isOpen) {
    if (db.isTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure on shutdown
      }
    }
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Ignore checkpoint failure on shutdown (e.g. :memory: or read-only)
    }
    db.close();
  }
}

/**
 * Executes a synchronous callback inside an atomic SQLite transaction (BEGIN IMMEDIATE / COMMIT / ROLLBACK),
 * or a SAVEPOINT when already inside an outer transaction.
 */
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    const sp = `pp_sp_${++savepointSeq}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Preserve original error
      }
      throw err;
    }
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve original error
      }
    }
    throw err;
  }
}

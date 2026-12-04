import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

const DEFAULT_MAX_BACKUPS = 5;
let backupSequence = 0;

/**
 * Creates a consistent hot backup of a WAL-mode SQLite database using VACUUM INTO
 * on a temporary file followed by an atomic rename.
 */
export async function createHotBackup(db: DatabaseSync, destPath: string): Promise<string> {
  if (!destPath || !destPath.trim()) {
    throw new Error("Backup destination path is required");
  }

  const resolvedDest = path.resolve(destPath);
  const destDir = path.dirname(resolvedDest);
  fs.mkdirSync(destDir, { recursive: true });

  const tmpPath = path.join(
    destDir,
    `.${path.basename(resolvedDest)}.${process.pid}.${Date.now()}.${++backupSequence}.tmp`,
  );
  fs.rmSync(tmpPath, { force: true });

  try {
    db.prepare("VACUUM INTO ?").run(tmpPath);
    fs.renameSync(tmpPath, resolvedDest);
    return resolvedDest;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure while propagating backup error
    }
    throw err;
  }
}

/**
 * Creates a timestamped hot backup inside `<dataDir>/backups/` and prunes oldest backups
 * so at most `maxKeep` files remain.
 */
export async function rotateStartupBackups(
  dataDir: string,
  db: DatabaseSync,
  maxKeep: number = DEFAULT_MAX_BACKUPS,
): Promise<string> {
  const backupsDir = path.join(path.resolve(dataDir), "backups");
  fs.mkdirSync(backupsDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const seq = String(++backupSequence).padStart(4, "0");
  const backupPath = path.join(backupsDir, `poneleplay-${stamp}-${seq}.sqlite`);

  await createHotBackup(db, backupPath);

  const keepLimit = Math.max(0, Math.floor(maxKeep));
  const entries = fs
    .readdirSync(backupsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.name.endsWith(".tmp") &&
        (entry.name.endsWith(".sqlite") || entry.name.endsWith(".db")),
    )
    .map((entry) => {
      const fullPath = path.join(backupsDir, entry.name);
      const stat = fs.statSync(fullPath);
      return { name: entry.name, fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  for (const stale of entries.slice(keepLimit)) {
    fs.rmSync(stale.fullPath, { force: true });
  }

  return backupPath;
}

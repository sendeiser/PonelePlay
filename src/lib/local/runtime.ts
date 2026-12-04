import os from "node:os";
import path from "node:path";

/**
 * Returns true only when PonelePlay is explicitly configured for local desktop/LAN execution.
 */
export function isLocalRuntime(): boolean {
  if (process.env.PONELEPLAY_RUNTIME !== undefined) {
    return process.env.PONELEPLAY_RUNTIME === "local";
  }
  return process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME === "local";
}

/**
 * Resolves the local persistent data directory for SQLite, backups, media, and session state.
 */
export function getLocalDataDir(): string {
  const configured = process.env.PONELEPLAY_DATA_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.join(os.homedir(), ".poneleplay");
}

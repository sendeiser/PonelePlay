import { getLocalDb } from "../db/connection";
import { ensureDbSchemaReady } from "../db/rpc-schema";

type CacheTable = "local_yt_cache" | "local_lyrics_cache";

function getCachedEntry(table: CacheTable, cacheKey: string): unknown | null {
  if (!cacheKey) {
    return null;
  }

  const db = getLocalDb();
  ensureDbSchemaReady(db);

  const row = db
    .prepare(`SELECT payload_json, expires_at FROM ${table} WHERE cache_key = ? LIMIT 1`)
    .get(cacheKey) as { payload_json: string; expires_at: number } | undefined;

  if (!row) {
    return null;
  }

  const now = Date.now();
  if (row.expires_at <= now) {
    db.prepare(`DELETE FROM ${table} WHERE cache_key = ?`).run(cacheKey);
    return null;
  }

  try {
    return JSON.parse(row.payload_json) as unknown;
  } catch {
    db.prepare(`DELETE FROM ${table} WHERE cache_key = ?`).run(cacheKey);
    return null;
  }
}

function setCachedEntry(
  table: CacheTable,
  cacheKey: string,
  payload: unknown,
  ttlSec: number,
): void {
  if (!cacheKey || typeof ttlSec !== "number" || !Number.isFinite(ttlSec)) {
    return;
  }

  const db = getLocalDb();
  ensureDbSchemaReady(db);

  if (ttlSec <= 0) {
    db.prepare(`DELETE FROM ${table} WHERE cache_key = ?`).run(cacheKey);
    return;
  }

  const now = Date.now();
  const expiresAt = Math.round(now + ttlSec * 1000);
  const payloadJson = JSON.stringify(payload);

  db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).run(now);
  db.prepare(
    `INSERT INTO ${table} (cache_key, payload_json, created_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       payload_json = excluded.payload_json,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`,
  ).run(cacheKey, payloadJson, now, expiresAt);
}

/**
 * Reads an unexpired YouTube metadata/search/playlist entry from SQLite `local_yt_cache`.
 */
export function getCachedYouTube(cacheKey: string): unknown | null {
  return getCachedEntry("local_yt_cache", cacheKey);
}

/**
 * Stores a YouTube metadata/search/playlist entry in SQLite `local_yt_cache` with a TTL in seconds.
 */
export function setCachedYouTube(
  cacheKey: string,
  payload: unknown,
  ttlSec: number,
): void {
  setCachedEntry("local_yt_cache", cacheKey, payload, ttlSec);
}

/**
 * Reads an unexpired lyrics entry from SQLite `local_lyrics_cache`.
 */
export function getCachedLyrics(cacheKey: string): unknown | null {
  return getCachedEntry("local_lyrics_cache", cacheKey);
}

/**
 * Stores a lyrics entry in SQLite `local_lyrics_cache` with a TTL in seconds.
 */
export function setCachedLyrics(
  cacheKey: string,
  payload: unknown,
  ttlSec: number,
): void {
  setCachedEntry("local_lyrics_cache", cacheKey, payload, ttlSec);
}

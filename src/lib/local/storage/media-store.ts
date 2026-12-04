import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { getLocalDataDir } from "../runtime";

const SAFE_TRACK_ID_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_EXT_RE = /^[a-z0-9]{1,10}$/;

const AUDIO_MIME_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".mpeg": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".flac": "audio/flac",
};

/**
 * Returns the canonical root directory for local media files (`<dataDir>/media`).
 */
export function getLocalMediaRoot(): string {
  return path.resolve(getLocalDataDir(), "media");
}

/**
 * Resolves a relative storage path inside `<dataDir>/media/`, rejecting path traversal,
 * null bytes, absolute paths, and Windows drive prefixes.
 */
export function resolveSafeMediaPath(storagePath: string): string {
  if (typeof storagePath !== "string") {
    throw new Error("Invalid media storage path");
  }
  if (storagePath.includes("\0")) {
    throw new Error("Invalid media storage path: null byte");
  }

  const normalized = storagePath.replace(/\\/g, "/").trim();
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new Error(`Unsafe media storage path: ${storagePath}`);
  }

  const segments = normalized.split("/").filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "." || seg === "..")
  ) {
    throw new Error(`Path traversal is not allowed: ${storagePath}`);
  }

  const mediaRoot = getLocalMediaRoot();
  const absPath = path.resolve(mediaRoot, ...segments);
  const rel = path.relative(mediaRoot, absPath);

  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Resolved media path escapes media root: ${storagePath}`);
  }

  return absPath;
}

/**
 * Atomically writes an uploaded or seeded audio track under `<dataDir>/media/tracks/<trackId>.<ext>`
 * from either a Buffer or a Web ReadableStream without buffering streams in memory.
 */
export async function saveLocalMediaFile(
  trackId: string,
  ext: string,
  bytes: Buffer | ReadableStream<Uint8Array>,
): Promise<{ storagePath: string; sizeBytes: number }> {
  const cleanTrackId = typeof trackId === "string" ? trackId.trim() : "";
  if (
    !cleanTrackId ||
    cleanTrackId === "." ||
    cleanTrackId === ".." ||
    cleanTrackId.includes("..") ||
    !SAFE_TRACK_ID_RE.test(cleanTrackId)
  ) {
    throw new Error(`Invalid trackId for local media: ${trackId}`);
  }

  const cleanExt =
    typeof ext === "string" ? ext.trim().replace(/^\.+/, "").toLowerCase() : "";
  if (!SAFE_EXT_RE.test(cleanExt)) {
    throw new Error(`Invalid file extension for local media: ${ext}`);
  }

  const storagePath = `tracks/${cleanTrackId}.${cleanExt}`;
  const absPath = resolveSafeMediaPath(storagePath);

  await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;

  let sizeBytes = 0;
  try {
    if (Buffer.isBuffer(bytes) || bytes instanceof Uint8Array) {
      await fs.promises.writeFile(tmpPath, bytes);
      sizeBytes = bytes.byteLength;
    } else if (
      bytes &&
      typeof (bytes as ReadableStream<Uint8Array>).getReader === "function"
    ) {
      const nodeReadable = Readable.fromWeb(
        bytes as unknown as NodeWebReadableStream<Uint8Array>,
      );
      await pipeline(nodeReadable, fs.createWriteStream(tmpPath));
      const stat = await fs.promises.stat(tmpPath);
      sizeBytes = stat.size;
    } else {
      throw new Error("Unsupported media payload: expected Buffer or ReadableStream");
    }

    await fs.promises.rename(tmpPath, absPath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }

  return { storagePath, sizeBytes };
}

/**
 * Maps an audio file extension to its HTTP Content-Type.
 */
export function getAudioContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return AUDIO_MIME_TYPES[ext] ?? "application/octet-stream";
}

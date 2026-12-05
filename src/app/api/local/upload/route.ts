import crypto from "node:crypto";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { isLocalRuntime } from "@/lib/local/runtime";
import { getLocalDb } from "@/lib/local/db/connection";
import { ensureDbSchemaReady } from "@/lib/local/db/rpc-schema";
import { getLocalSessionFromRequest } from "@/lib/local/auth/session";
import { resolveActiveSessionUser } from "@/lib/local/auth/local-auth-service";
import { saveLocalMediaFile } from "@/lib/local/storage/media-store";
import { MAX_UPLOAD_SIZE_BYTES } from "@/lib/domain/upload";

export const dynamic = "force-dynamic";

const ALLOWED_AUDIO_EXTENSIONS = new Set([
  "mp3",
  "mpeg",
  "m4a",
  "aac",
  "ogg",
  "opus",
  "wav",
  "webm",
  "flac",
]);

function isDisallowedPayloadHeader(bytes: Buffer): boolean {
  if (bytes.length === 0) return true;
  if (bytes.subarray(0, 2).toString("ascii") === "MZ") return true;
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    return true; // ELF executable
  }
  if (bytes.subarray(0, 15).toString("ascii") === "SQLite format 3") return true;
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") return true;

  const headText = bytes.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
  if (
    headText.startsWith("<!doctype") ||
    headText.startsWith("<html") ||
    headText.startsWith("<script") ||
    headText.startsWith("<?php") ||
    headText.startsWith("#!/")
  ) {
    return true;
  }
  return false;
}

function resolveExtension(rawPath: string, fileName: string): string {
  const fromPath = rawPath ? path.extname(rawPath).replace(/^\.+/, "").toLowerCase() : "";
  if (fromPath) return fromPath;
  const fromFile = fileName ? path.extname(fileName).replace(/^\.+/, "").toLowerCase() : "";
  return fromFile;
}

function deriveSafeTrackId(rawTrackId: string, rawPath: string, bytes: Buffer): string {
  const cleanTrackId = rawTrackId.trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
  if (cleanTrackId && cleanTrackId !== "." && cleanTrackId !== "..") {
    return cleanTrackId.slice(0, 120);
  }

  if (rawPath.trim()) {
    const withoutExt = rawPath.trim().replace(/\\/g, "/").replace(/\.[^/.]+$/, "");
    const sanitized = withoutExt
      .replace(/^tracks\//i, "")
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (sanitized && sanitized !== "." && sanitized !== "..") {
      return sanitized.slice(0, 120);
    }
  }

  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export async function POST(req: NextRequest) {
  if (!isLocalRuntime()) {
    return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  }

  const db = getLocalDb();
  ensureDbSchemaReady(db);

  const sessionPayload = getLocalSessionFromRequest(req);
  const activeUser = sessionPayload ? resolveActiveSessionUser(sessionPayload, db) : null;
  if (!sessionPayload || !activeUser) {
    return NextResponse.json(
      { ok: false, error: "Authentication required" },
      { status: 401 },
    );
  }
  if (activeUser.role !== "owner") {
    return NextResponse.json(
      { ok: false, error: "Owner permission required" },
      { status: 403 },
    );
  }

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Se esperaba multipart/form-data con el archivo de audio." },
      { status: 400 },
    );
  }

  const fileEntry = formData.get("file");
  if (!fileEntry || typeof (fileEntry as Blob).arrayBuffer !== "function") {
    return NextResponse.json(
      { ok: false, error: "Falta el archivo de audio en el campo 'file'." },
      { status: 400 },
    );
  }

  const fileBlob = fileEntry as File;
  const rawTrackId = typeof formData.get("trackId") === "string" ? String(formData.get("trackId")) : "";
  const rawPath = typeof formData.get("path") === "string" ? String(formData.get("path")) : "";
  const fileName = typeof fileBlob.name === "string" ? fileBlob.name : "";

  const ext = resolveExtension(rawPath, fileName);
  if (!ext || !ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
    return NextResponse.json(
      { ok: false, error: "Solo se admiten archivos de audio válidos (.mp3, .m4a, .ogg, .wav, .flac)." },
      { status: 400 },
    );
  }

  const mime = (fileBlob.type || "").toLowerCase().trim();
  if (
    mime &&
    mime !== "application/octet-stream" &&
    !mime.startsWith("audio/") &&
    mime !== "video/mp4" &&
    mime !== "video/webm"
  ) {
    return NextResponse.json(
      { ok: false, error: `Tipo MIME no permitido para audio: ${mime}` },
      { status: 400 },
    );
  }

  if (typeof fileBlob.size === "number" && fileBlob.size > MAX_UPLOAD_SIZE_BYTES) {
    return NextResponse.json(
      { ok: false, error: "El archivo excede el límite máximo de 25 MB." },
      { status: 400 },
    );
  }

  const bytes = Buffer.from(await fileBlob.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_UPLOAD_SIZE_BYTES) {
    return NextResponse.json(
      { ok: false, error: "El archivo está vacío o excede el tamaño máximo permitido (25 MB)." },
      { status: 400 },
    );
  }

  if (isDisallowedPayloadHeader(bytes)) {
    return NextResponse.json(
      { ok: false, error: "El contenido del archivo no corresponde a un audio válido." },
      { status: 400 },
    );
  }

  const trackId = deriveSafeTrackId(rawTrackId, rawPath, bytes);
  const saved = await saveLocalMediaFile(trackId, ext, bytes);

  return NextResponse.json({
    ok: true,
    path: saved.storagePath,
    sizeBytes: saved.sizeBytes,
  });
}

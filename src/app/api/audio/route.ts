import fs from "node:fs";
import { Readable } from "node:stream";
import { NextRequest, NextResponse } from "next/server";
import { createAdminSupabase } from "@/lib/api/supabase/admin";
import { getLocalDb } from "@/lib/local/db/connection";
import { ensureDbSchemaReady } from "@/lib/local/db/rpc-schema";
import { isLocalRuntime } from "@/lib/local/runtime";
import {
  getAudioContentType,
  resolveSafeMediaPath,
} from "@/lib/local/storage/media-store";

export const dynamic = "force-dynamic";

interface ParsedByteRange {
  start: number;
  end: number;
}

function parseByteRange(
  rangeHeader: string,
  totalSize: number,
): ParsedByteRange | null {
  if (totalSize <= 0) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return null;
  }

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) {
    return null;
  }

  if (!startStr) {
    const suffixLength = Number(endStr);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  const end = endStr ? Math.min(Number(endStr), totalSize - 1) : totalSize - 1;

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return null;
  }

  return { start, end };
}

async function handleLocalAudioRequest(req: NextRequest): Promise<NextResponse> {
  const trackId = req.nextUrl.searchParams.get("trackId")?.trim() || "";
  const rawPath = req.nextUrl.searchParams.get("path")?.trim() || "";

  if (!trackId && !rawPath) {
    return NextResponse.json({ ok: false, error: "invalid_path" }, { status: 400 });
  }

  if (rawPath) {
    if (rawPath.length > 300) {
      return NextResponse.json({ ok: false, error: "invalid_path" }, { status: 400 });
    }
    try {
      resolveSafeMediaPath(rawPath);
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_path" }, { status: 400 });
    }
  }

  const db = getLocalDb();
  ensureDbSchemaReady(db);

  const trackRow = (
    trackId
      ? db
          .prepare("SELECT id, storage_path FROM tracks WHERE id = ? LIMIT 1")
          .get(trackId)
      : db
          .prepare("SELECT id, storage_path FROM tracks WHERE storage_path = ? LIMIT 1")
          .get(rawPath)
  ) as { id: string; storage_path: string | null } | undefined;

  if (!trackRow?.storage_path) {
    return NextResponse.json({ ok: false, error: "track_not_found" }, { status: 404 });
  }

  let absPath: string;
  try {
    absPath = resolveSafeMediaPath(trackRow.storage_path);
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_path" }, { status: 400 });
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch {
    return NextResponse.json({ ok: false, error: "file_not_found" }, { status: 404 });
  }

  if (!stat.isFile()) {
    return NextResponse.json({ ok: false, error: "file_not_found" }, { status: 404 });
  }

  const totalSize = stat.size;
  const contentType = getAudioContentType(absPath);
  const rangeHeader = req.headers.get("range");

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, totalSize);
    if (!parsed) {
      return new NextResponse(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          "Accept-Ranges": "bytes",
        },
      });
    }

    const { start, end } = parsed;
    const chunkSize = end - start + 1;
    const nodeStream = fs.createReadStream(absPath, { start, end });
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;

    return new NextResponse(webStream, {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(chunkSize),
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=300",
      },
    });
  }

  if (totalSize === 0) {
    return new NextResponse(new Uint8Array(0), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": "0",
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=300",
      },
    });
  }

  const nodeStream = fs.createReadStream(absPath);
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;

  return new NextResponse(webStream, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(totalSize),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=300",
    },
  });
}

export async function GET(req: NextRequest) {
  try {
    if (isLocalRuntime()) {
      return await handleLocalAudioRequest(req);
    }

    const rawPath = req.nextUrl.searchParams.get("path")?.trim() || "";
    if (!rawPath || rawPath.length > 300 || rawPath.includes("..") || rawPath.startsWith("/")) {
      return NextResponse.json({ ok: false, error: "invalid_path" }, { status: 400 });
    }

    const admin = createAdminSupabase();

    // Verify path belongs to a registered track before signing private bucket access
    const { data: trackRow, error: lookupError } = await admin
      .from("tracks")
      .select("id")
      .eq("storage_path", rawPath)
      .limit(1)
      .maybeSingle();

    if (lookupError || !trackRow) {
      return NextResponse.json({ ok: false, error: "track_not_found" }, { status: 404 });
    }

    const { data: signed, error: signError } = await admin.storage
      .from("track-audio")
      .createSignedUrl(rawPath, 3600);

    if (signError || !signed?.signedUrl) {
      return NextResponse.json({ ok: false, error: "sign_failed" }, { status: 500 });
    }

    return NextResponse.redirect(signed.signedUrl, {
      status: 302,
      headers: {
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch {
    return NextResponse.json({ ok: false, error: "audio_proxy_error" }, { status: 500 });
  }
}

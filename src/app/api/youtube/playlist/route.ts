import { NextResponse } from "next/server";
import { parseYoutubePlaylistId } from "@/lib/domain/youtube";
import {
  fetchYouTubePlaylistServer,
  type YouTubePlaylistPayload,
} from "@/lib/server/youtube-playlist";
import { isLocalRuntime } from "@/lib/local/runtime";
import {
  getCachedYouTube,
  setCachedYouTube,
} from "@/lib/local/cache/yt-lyrics-cache";

const LOCAL_YT_PLAYLIST_TTL_SEC = 3600;

async function resolvePlaylistPayload(
  playlistId: string,
): Promise<{ playlist: YouTubePlaylistPayload; cached?: boolean } | null> {
  if (isLocalRuntime()) {
    const cacheKey = `playlist:${playlistId}`;
    const cached = getCachedYouTube(cacheKey) as YouTubePlaylistPayload | null;
    if (cached && Array.isArray(cached.tracks)) {
      return { playlist: cached, cached: true };
    }

    const playlist = await fetchYouTubePlaylistServer(playlistId);
    if (playlist) {
      setCachedYouTube(cacheKey, playlist, LOCAL_YT_PLAYLIST_TTL_SEC);
      return { playlist };
    }
    return null;
  }

  const playlist = await fetchYouTubePlaylistServer(playlistId);
  return playlist ? { playlist } : null;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const raw =
    searchParams.get("id") ||
    searchParams.get("url") ||
    searchParams.get("list") ||
    searchParams.get("q") ||
    "";

  if (!raw.trim()) {
    return NextResponse.json({ error: "Missing playlist identifier or URL" }, { status: 400 });
  }

  const playlistId = parseYoutubePlaylistId(raw) || raw.trim();
  if (!playlistId) {
    return NextResponse.json({ error: "Invalid YouTube playlist URL or ID" }, { status: 400 });
  }

  const resolved = await resolvePlaylistPayload(playlistId);
  if (!resolved) {
    return NextResponse.json(
      { error: "No se pudo cargar la lista de reproducción. Verificá que sea pública o no esté vacía." },
      { status: 404 },
    );
  }

  return NextResponse.json(resolved);
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const raw = typeof body.id === "string" ? body.id : typeof body.url === "string" ? body.url : "";
    const playlistId = parseYoutubePlaylistId(raw) || raw.trim();

    if (!playlistId) {
      return NextResponse.json({ error: "Invalid YouTube playlist URL or ID" }, { status: 400 });
    }

    const resolved = await resolvePlaylistPayload(playlistId);
    if (!resolved) {
      return NextResponse.json(
        { error: "No se pudo cargar la lista de reproducción. Verificá que sea pública o no esté vacía." },
        { status: 404 },
      );
    }

    return NextResponse.json(resolved);
  } catch {
    return NextResponse.json({ error: "Bad Request" }, { status: 400 });
  }
}


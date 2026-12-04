// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { closeLocalDb, getLocalDb } from "../db/connection";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import {
  resolveSafeMediaPath,
  saveLocalMediaFile,
} from "../storage/media-store";
import {
  getCachedLyrics,
  getCachedYouTube,
  setCachedLyrics,
  setCachedYouTube,
} from "../cache/yt-lyrics-cache";
import { GET as audioGet } from "../../../app/api/audio/route";
import { GET as lyricsGet } from "../../../app/api/lyrics/route";
import { GET as youtubeSearchGet } from "../../../app/api/youtube/search/route";
import { GET as youtubePlaylistGet } from "../../../app/api/youtube/playlist/route";

function seedVenueAndTrack(trackId: string, storagePath: string) {
  const db = getLocalDb();
  ensureDbSchemaReady(db);
  db.prepare(
    "INSERT OR IGNORE INTO venues (id, owner_id, name, slug) VALUES (?, ?, ?, ?)",
  ).run("venue-1", "owner-1", "Bar Local", "bar-local");

  db.prepare(
    `INSERT INTO tracks (
      id, venue_id, source, title, artist, duration_seconds, storage_path, dedupe_key, status, created_by_kind
    ) VALUES (?, ?, 'upload', ?, ?, 180, ?, ?, 'active', 'owner')`,
  ).run(
    trackId,
    "venue-1",
    "Tema Local",
    "Artista Local",
    storagePath,
    `file:${trackId}`,
  );
}

describe("local media storage (HTTP 206) and SQLite YouTube/Lyrics cache", () => {
  let tempDir: string;
  const originalRuntime = process.env.PONELEPLAY_RUNTIME;
  const originalPublicRuntime = process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
  const originalDataDir = process.env.PONELEPLAY_DATA_DIR;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-media-"));
    process.env.PONELEPLAY_RUNTIME = "local";
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    process.env.PONELEPLAY_DATA_DIR = tempDir;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    closeLocalDb();

    const restore = (key: string, val: string | undefined) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restore("PONELEPLAY_RUNTIME", originalRuntime);
    restore("NEXT_PUBLIC_PONELEPLAY_RUNTIME", originalPublicRuntime);
    restore("PONELEPLAY_DATA_DIR", originalDataDir);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("saveLocalMediaFile stores Buffer and ReadableStream safely under <dataDir>/media/", async () => {
    const buf = Buffer.alloc(512);
    for (let i = 0; i < buf.length; i++) {
      buf[i] = i % 251;
    }

    const saved = await saveLocalMediaFile("track-1", "mp3", buf);
    expect(saved.sizeBytes).toBe(512);
    expect(saved.storagePath).toMatch(/track-1\.mp3$/);

    const absPath = resolveSafeMediaPath(saved.storagePath);
    const mediaRoot = path.resolve(tempDir, "media");
    expect(absPath.startsWith(mediaRoot + path.sep)).toBe(true);
    expect(fs.readFileSync(absPath).equals(buf)).toBe(true);

    const streamBytes = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(streamBytes.slice(0, 3));
        controller.enqueue(streamBytes.slice(3));
        controller.close();
      },
    });
    const savedStream = await saveLocalMediaFile("track-stream", ".MP3", stream);
    expect(savedStream.sizeBytes).toBe(6);
    const absStreamPath = resolveSafeMediaPath(savedStream.storagePath);
    expect(Buffer.from(fs.readFileSync(absStreamPath))).toEqual(Buffer.from(streamBytes));
  });

  it("resolveSafeMediaPath blocks path traversal and absolute escapes", () => {
    expect(() => resolveSafeMediaPath("../../Windows/win.ini")).toThrow();
    expect(() => resolveSafeMediaPath("..\\..\\Windows\\win.ini")).toThrow();
    expect(() => resolveSafeMediaPath("/etc/passwd")).toThrow();
    expect(() => resolveSafeMediaPath("C:\\Windows\\win.ini")).toThrow();
    expect(() => resolveSafeMediaPath("   ")).toThrow();
    expect(() => resolveSafeMediaPath("venue-1/../secret.mp3")).toThrow();
  });

  it("GET /api/audio supports HTTP 206 Partial Content byte ranges and 200 full stream without buffering file in RAM", async () => {
    const totalLen = 1024;
    const buf = Buffer.alloc(totalLen);
    for (let i = 0; i < totalLen; i++) {
      buf[i] = (i * 7 + 13) % 256;
    }

    const { storagePath } = await saveLocalMediaFile("track-1", "mp3", buf);
    seedVenueAndTrack("track-1", storagePath);

    const readFileSpy = vi.spyOn(fs, "readFileSync");
    const readFileAsyncSpy = vi.spyOn(fs.promises, "readFile");
    const createReadStreamSpy = vi.spyOn(fs, "createReadStream");

    const rangeRes = await audioGet(
      new NextRequest("http://localhost:3000/api/audio?trackId=track-1", {
        headers: { range: "bytes=0-99" },
      }),
    );

    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-99/${totalLen}`);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-length")).toBe("100");
    expect(rangeRes.headers.get("content-type")).toBe("audio/mpeg");

    const rangeBody = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBody.length).toBe(100);
    expect(rangeBody.equals(buf.subarray(0, 100))).toBe(true);

    // Mid-file range by storage_path query parameter
    const pathRangeRes = await audioGet(
      new NextRequest(
        `http://localhost:3000/api/audio?path=${encodeURIComponent(storagePath)}`,
        { headers: { range: "bytes=200-349" } },
      ),
    );
    expect(pathRangeRes.status).toBe(206);
    expect(pathRangeRes.headers.get("content-range")).toBe(`bytes 200-349/${totalLen}`);
    expect(pathRangeRes.headers.get("content-length")).toBe("150");
    const pathRangeBody = Buffer.from(await pathRangeRes.arrayBuffer());
    expect(pathRangeBody.equals(buf.subarray(200, 350))).toBe(true);

    // Full file without Range header -> 200 OK
    const fullRes = await audioGet(
      new NextRequest("http://localhost:3000/api/audio?trackId=track-1"),
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
    expect(fullRes.headers.get("content-length")).toBe(String(totalLen));
    const fullBody = Buffer.from(await fullRes.arrayBuffer());
    expect(fullBody.equals(buf)).toBe(true);

    // Out-of-bounds range -> 416
    const badRangeRes = await audioGet(
      new NextRequest("http://localhost:3000/api/audio?trackId=track-1", {
        headers: { range: "bytes=5000-6000" },
      }),
    );
    expect(badRangeRes.status).toBe(416);
    expect(badRangeRes.headers.get("content-range")).toBe(`bytes */${totalLen}`);

    // Path traversal via HTTP -> 400
    const traversalRes = await audioGet(
      new NextRequest("http://localhost:3000/api/audio?path=../../Windows/win.ini"),
    );
    expect(traversalRes.status).toBe(400);

    // Ensure streaming was used and whole-file fs read was never called
    expect(createReadStreamSpy).toHaveBeenCalledTimes(3);
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(readFileAsyncSpy).not.toHaveBeenCalled();
  });

  it("local_yt_cache and local_lyrics_cache support write, read, overwrite, and TTL expiration", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T00:00:00.000Z"));

    const ytPayload = {
      results: [{ videoId: "dQw4w9WgXcQ", title: "Test Song", artist: "Artist" }],
    };
    setCachedYouTube("search:test__false", ytPayload, 60);
    expect(getCachedYouTube("search:test__false")).toEqual(ytPayload);

    vi.advanceTimersByTime(59_000);
    expect(getCachedYouTube("search:test__false")).toEqual(ytPayload);

    vi.advanceTimersByTime(2_000);
    expect(getCachedYouTube("search:test__false")).toBeNull();

    const lyricsPayload = {
      found: true,
      synced: true,
      source: "lrclib_synced",
      lines: [{ time: 1.5, text: "Hola mundo" }],
      plainLines: ["Hola mundo"],
    };
    setCachedLyrics("|hola|artista", lyricsPayload, 30);
    expect(getCachedLyrics("|hola|artista")).toEqual(lyricsPayload);

    // Overwrite resets TTL
    const updatedLyrics = { ...lyricsPayload, plainLines: ["Actualizado"] };
    setCachedLyrics("|hola|artista", updatedLyrics, 120);
    vi.advanceTimersByTime(45_000);
    expect(getCachedLyrics("|hola|artista")).toEqual(updatedLyrics);

    vi.advanceTimersByTime(80_000);
    expect(getCachedLyrics("|hola|artista")).toBeNull();
  });

  it("/api/youtube/search & /api/youtube/playlist use SQLite cache first in local mode and degrade gracefully offline", async () => {
    // 1. Pre-populated SQLite cache avoids remote fetch
    setCachedYouTube("search:soda stereo__false", {
      results: [
        {
          videoId: "abc12345678",
          title: "De Musica Ligera",
          artist: "Soda Stereo",
          duration: "3:32",
          durationSeconds: 212,
          thumbnailUrl: "https://img.youtube.com/vi/abc12345678/hqdefault.jpg",
        },
      ],
    }, 3600);

    const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const cachedSearchRes = await youtubeSearchGet(
      new Request("http://localhost:3000/api/youtube/search?q=Soda+Stereo"),
    );
    expect(cachedSearchRes.status).toBe(200);
    const cachedSearchJson = await cachedSearchRes.json();
    expect(cachedSearchJson.results).toHaveLength(1);
    expect(cachedSearchJson.results[0].videoId).toBe("abc12345678");
    expect(cachedSearchJson.cached).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Cache miss + offline returns graceful fallback without throwing 500
    const offlineMissRes = await youtubeSearchGet(
      new Request("http://localhost:3000/api/youtube/search?q=inexistent-offline-track-xyz"),
    );
    expect(offlineMissRes.status).toBe(200);
    const offlineMissJson = await offlineMissRes.json();
    expect(Array.isArray(offlineMissJson.results)).toBe(true);

    // 3. Online direct video oEmbed populates SQLite cache, then subsequent offline request serves cached metadata
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          title: "Persiana Americana",
          author_name: "Soda Stereo",
          thumbnail_url: "https://img.youtube.com/vi/xyz12345678/hqdefault.jpg",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const onlineDirectRes = await youtubeSearchGet(
      new Request(
        `http://localhost:3000/api/youtube/search?q=${encodeURIComponent("https://www.youtube.com/watch?v=xyz12345678")}`,
      ),
    );
    expect(onlineDirectRes.status).toBe(200);
    const onlineDirectJson = await onlineDirectRes.json();
    expect(onlineDirectJson.results[0].title).toBe("Persiana Americana");

    // Now offline: must still return "Persiana Americana" from SQLite cache
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;
    const offlineDirectRes = await youtubeSearchGet(
      new Request(
        `http://localhost:3000/api/youtube/search?q=${encodeURIComponent("https://www.youtube.com/watch?v=xyz12345678")}`,
      ),
    );
    expect(offlineDirectRes.status).toBe(200);
    const offlineDirectJson = await offlineDirectRes.json();
    expect(offlineDirectJson.results[0].title).toBe("Persiana Americana");

    // 4. Playlist route uses SQLite cache first and degrades cleanly offline
    setCachedYouTube(
      "playlist:PLtest123",
      {
        id: "PLtest123",
        title: "Noche Bar",
        author: "DJ Local",
        trackCount: 1,
        tracks: [
          {
            videoId: "abc12345678",
            title: "De Musica Ligera",
            artist: "Soda Stereo",
            duration: "3:32",
            durationSeconds: 212,
            thumbnailUrl: "https://img.youtube.com/vi/abc12345678/hqdefault.jpg",
          },
        ],
      },
      3600,
    );

    const plCachedRes = await youtubePlaylistGet(
      new Request("http://localhost:3000/api/youtube/playlist?id=PLtest123"),
    );
    expect(plCachedRes.status).toBe(200);
    const plCachedJson = await plCachedRes.json();
    expect(plCachedJson.playlist.title).toBe("Noche Bar");

    const plOfflineMiss = await youtubePlaylistGet(
      new Request("http://localhost:3000/api/youtube/playlist?id=PLmissingOffline"),
    );
    expect(plOfflineMiss.status).toBe(404);
  });

  it("/api/lyrics uses SQLite cache first in local mode, persists remote hits, and degrades gracefully offline", async () => {
    // 1. Offline cache miss returns graceful found: false
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;

    const offlineRes = await lyricsGet(
      new NextRequest("http://localhost:3000/api/lyrics?title=Sin+Internet&artist=Nadie"),
    );
    expect(offlineRes.status).toBe(200);
    const offlineJson = await offlineRes.json();
    expect(offlineJson.ok).toBe(true);
    expect(offlineJson.found).toBe(false);
    expect(offlineJson.source).toBe("none");

    // 2. Online LRCLIB hit populates SQLite cache
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("lrclib.net/api/get")) {
        return new Response(
          JSON.stringify({
            trackName: "Musica Ligera",
            artistName: "Soda Stereo",
            duration: 212,
            syncedLyrics: "[00:10.00] Ella durmio al calor de las masas",
            plainLyrics: "Ella durmio al calor de las masas",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const onlineRes = await lyricsGet(
      new NextRequest("http://localhost:3000/api/lyrics?title=Musica+Ligera&artist=Soda+Stereo"),
    );
    expect(onlineRes.status).toBe(200);
    const onlineJson = await onlineRes.json();
    expect(onlineJson.found).toBe(true);
    expect(onlineJson.synced).toBe(true);
    expect(onlineJson.lines).toHaveLength(1);

    // 3. Subsequent offline request serves from SQLite without remote fetch
    const offlineFetchSpy = vi.fn().mockRejectedValue(new Error("offline"));
    globalThis.fetch = offlineFetchSpy as unknown as typeof fetch;

    const cachedRes = await lyricsGet(
      new NextRequest("http://localhost:3000/api/lyrics?title=Musica+Ligera&artist=Soda+Stereo"),
    );
    expect(cachedRes.status).toBe(200);
    const cachedJson = await cachedRes.json();
    expect(cachedJson.found).toBe(true);
    expect(cachedJson.lines[0].text).toBe("Ella durmio al calor de las masas");
    expect(offlineFetchSpy).not.toHaveBeenCalled();
  });

  it("cloud mode (!isLocalRuntime) does not read or write local SQLite caches", async () => {
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;

    // Seed local SQLite cache that cloud mode MUST ignore
    setCachedYouTube("search:cloud test__false", {
      results: [{ videoId: "localOnly123", title: "Should Not Appear", artist: "Local" }],
    }, 3600);
    setCachedLyrics("|cloud song|cloud artist", {
      found: true,
      synced: false,
      source: "lrclib_plain",
      lines: [],
      plainLines: ["Local cached line"],
    }, 3600);

    globalThis.fetch = vi.fn().mockRejectedValue(new Error("network disabled")) as unknown as typeof fetch;

    const ytCloudRes = await youtubeSearchGet(
      new Request("http://localhost:3000/api/youtube/search?q=Cloud+Test"),
    );
    const ytCloudJson = await ytCloudRes.json();
    expect(ytCloudJson.results).toEqual([]);

    const lyricsCloudRes = await lyricsGet(
      new NextRequest("http://localhost:3000/api/lyrics?title=Cloud+Song&artist=Cloud+Artist"),
    );
    const lyricsCloudJson = await lyricsCloudRes.json();
    expect(lyricsCloudJson.found).toBe(false);

    // Cloud /api/audio preserves `path` requirement (trackId alone returns 400 invalid_path in cloud mode)
    const audioCloudNoPathRes = await audioGet(
      new NextRequest("http://localhost:3000/api/audio?trackId=track-1"),
    );
    expect(audioCloudNoPathRes.status).toBe(400);
    const audioCloudNoPathJson = await audioCloudNoPathRes.json();
    expect(audioCloudNoPathJson.error).toBe("invalid_path");
  });
});

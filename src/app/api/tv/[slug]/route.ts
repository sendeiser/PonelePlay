import { NextRequest, NextResponse } from "next/server";
import { createAdminSupabase } from "@/lib/api/supabase/admin";
import { partitionQueueAndProposals } from "@/lib/domain/queue";
import {
  resolveActiveSkipVoteForTrack,
  resolveEffectiveQueueThreshold,
} from "@/lib/domain/party";
import { loadVenuePartyConfigFromDb } from "@/lib/api/party-server";
import { resolveRequestOriginForQr } from "@/lib/local/network/lan-origin";
import { getCachedTvFeed, setCachedTvFeed } from "@/lib/sync/server-notify";

interface QueueItemFeed {
  id: string;
  trackId?: string;
  title: string;
  artist: string;
  source?: string;
  youtubeVideoId?: string | null;
  storagePath?: string | null;
  thumbnailUrl?: string | null;
  durationSeconds?: number | null;
  voteCount: number;
  createdAt: string;
  status?: string;
  guestName?: string | null;
  dedication?: string | null;
  isKaraoke?: boolean;
}

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  try {
    const { slug } = await params;
    if (!slug) {
      return NextResponse.json({ ok: false, error: "slug_required" }, { status: 400 });
    }

    const deviceIdParam =
      req.nextUrl.searchParams.get("device_id") || req.headers.get("x-device-id") || "default";
    const skipCache = req.nextUrl.searchParams.get("internalSync") === "1";
    const cacheKey = `${slug}:${deviceIdParam}`;
    if (!skipCache) {
      const cached = getCachedTvFeed<Record<string, unknown>>(cacheKey);
      if (cached) {
        return NextResponse.json(cached, {
          headers: {
            "Cache-Control": "no-store, max-age=0",
            "Access-Control-Allow-Origin": "*",
            "X-Sync-Cache": "hit",
          },
        });
      }
    }

    const admin = createAdminSupabase();

    // 1. Get venue
    const { data: venue, error: venueErr } = await admin
      .from("venues")
      .select("id, name, slug")
      .eq("slug", slug)
      .maybeSingle();

    if (venueErr || !venue) {
      return NextResponse.json({ ok: false, error: "venue_not_found" }, { status: 404 });
    }

    // 2. Fetch Night State via RPC
    const { data: stateData } = await admin.rpc(
      "get_night_state" as never,
      { p_venue_slug: slug } as never,
    );

    // 3. Fetch venue_playback_state
    const { data: playState } = await admin
      .from("venue_playback_state")
      .select("*")
      .eq("venue_id", venue.id)
      .maybeSingle();

    const rawState = (stateData || {}) as Record<string, unknown>;
    const rawQueue = (rawState.queue as QueueItemFeed[]) || [];
    const rawCandidates = (rawState.candidates as QueueItemFeed[]) || [];

    // 4. Load Party Mode config & guest metadata
    const { partyConfig, itemMeta } = await loadVenuePartyConfigFromDb(admin, slug);
    const effectiveThreshold = resolveEffectiveQueueThreshold(partyConfig);

    // Map now playing track
    const nowPlayingTrack = playState?.current_track
      ? (playState.current_track as Record<string, unknown>)
      : (rawState.nowPlaying as Record<string, unknown>) || null;

    // Partition queue items and candidate proposals using effective threshold
    const { activeQueue, candidateProposals } = partitionQueueAndProposals<QueueItemFeed>(
      rawQueue,
      rawCandidates,
      effectiveThreshold,
    );

    const sanitizeVoteCount = (count: unknown): number => {
      const n = Number(count ?? 0);
      return n >= 9999 ? 0 : Math.max(0, n);
    };

    const { proto, host, isLocal } = resolveRequestOriginForQr(req);
    const clientUrl = `${proto}://${host}/p/${slug}`;

    const deviceId = req.nextUrl.searchParams.get("device_id") || req.headers.get("x-device-id");
    let displayConfig = {
      mode: "SALON",
      showQueue: true,
      showProposals: true,
      theme: "neon",
      scale: "normal",
      tvMuted: true,
    };

    try {
      const { data: storedRow } = await admin
        .from("venue_playlists")
        .select("description")
        .eq("venue_id", venue.id)
        .eq("name", "__tv_display_config__")
        .maybeSingle();

      if (storedRow?.description) {
        const parsed = JSON.parse(storedRow.description);
        const globalCfg = parsed.global || parsed;
        const devCfg = deviceId && parsed.devices ? parsed.devices[deviceId] : null;
        displayConfig = {
          ...displayConfig,
          ...globalCfg,
          ...(devCfg || {}),
        };
      }
    } catch {
      // Fallback to default
    }

    const nowMs = Date.now();
    const currentDed = itemMeta["__current_dedication__"] as
      | { guestName?: string | null; dedication?: string | null; timestamp?: number }
      | undefined;
    const isCurrentDedActive = Boolean(
      currentDed?.dedication &&
      typeof currentDed.timestamp === "number" &&
      nowMs - currentDed.timestamp < 300000,
    );

    const resolveMeta = (item: Record<string, unknown>) => {
      const id = String(item.itemId || item.id || "");
      const trackId = String(item.trackId || "");
      const ytId = item.youtubeVideoId ? String(item.youtubeVideoId) : "";
      const titleKey = item.title ? `title:${String(item.title).toLowerCase()}` : "";
      const meta =
        itemMeta[id] ||
        (trackId ? itemMeta[trackId] : undefined) ||
        (ytId ? itemMeta[`yt:${ytId}`] : undefined) ||
        (titleKey ? itemMeta[titleKey] : undefined);

      let dedication = (item.dedication as string | null) ?? meta?.dedication ?? null;
      let guestName = (item.guestName as string | null) ?? meta?.guestName ?? null;

      if (isCurrentDedActive && currentDed?.dedication) {
        dedication = currentDed.dedication;
        if (currentDed.guestName) guestName = currentDed.guestName;
      }

      return {
        guestName,
        dedication,
        isKaraoke: Boolean(item.isKaraoke ?? meta?.isKaraoke ?? false),
      };
    };

    let effectiveNowPlaying =
      nowPlayingTrack ||
      (activeQueue.length > 0 ? (activeQueue[0] as unknown as Record<string, unknown>) : null);

    if (!effectiveNowPlaying) {
      const { data: fbRows } = await admin
        .from("fallback_tracks")
        .select("id, position, tracks(id, title, artist, source, storage_path, duration_seconds, thumbnail_url, youtube_video_id)")
        .eq("venue_id", venue.id)
        .order("position", { ascending: true })
        .limit(1);

      if (fbRows && fbRows.length > 0) {
        const fbTrack = Array.isArray(fbRows[0].tracks) ? fbRows[0].tracks[0] : fbRows[0].tracks;
        if (
          fbTrack &&
          typeof fbTrack === "object" &&
          (("youtube_video_id" in fbTrack && fbTrack.youtube_video_id) ||
            ("storage_path" in fbTrack && fbTrack.storage_path))
        ) {
          effectiveNowPlaying = {
            itemId: `fb-${fbTrack.id}`,
            trackId: fbTrack.id,
            title: fbTrack.title,
            artist: fbTrack.artist,
            source: fbTrack.source || (fbTrack.storage_path ? "upload" : "youtube"),
            youtubeVideoId: fbTrack.youtube_video_id ?? null,
            storagePath: "storage_path" in fbTrack ? fbTrack.storage_path ?? null : null,
            thumbnailUrl: fbTrack.thumbnail_url ?? null,
            durationSeconds: Number(fbTrack.duration_seconds ?? 210),
            voteCount: 0,
          };
        }
      }
    }

    if (!effectiveNowPlaying && isCurrentDedActive) {
      effectiveNowPlaying = {
        itemId: "now-playing-live-dedication",
        trackId: "live-dedication-track",
        title: venue.name,
        artist: "Salón en Vivo",
        youtubeVideoId: "oMpaVIio3UQ",
        durationSeconds: 300,
        voteCount: 0,
        guestName: currentDed?.guestName ?? null,
        dedication: currentDed?.dedication ?? null,
      };
    }

    const curTrackMeta = (playState?.current_track as Record<string, unknown>) || {};
    const anchorPos = Number(curTrackMeta.positionSeconds ?? 0);
    const anchorMs = Number(curTrackMeta.anchorTimestampMs ?? 0);
    const seekSeq = Number(curTrackMeta.seekSeq ?? 0);
    const isPausedFlag = Boolean(playState?.is_paused);
    const trackDur = Number(effectiveNowPlaying?.durationSeconds ?? 210);
    const livePositionSeconds =
      !isPausedFlag && anchorMs > 0
        ? Math.min(
            trackDur > 0 ? trackDur : 9999,
            Math.max(0, Math.round((anchorPos + Math.max(0, nowMs - anchorMs) / 1000) * 100) / 100),
          )
        : Math.max(0, anchorPos);
    // Hydrate storagePath for uploaded tracks when get_night_state RPC omits storage_path
    const missingStorageIds = new Set<string>();
    if (
      effectiveNowPlaying &&
      effectiveNowPlaying.source === "upload" &&
      !effectiveNowPlaying.storagePath &&
      typeof effectiveNowPlaying.trackId === "string"
    ) {
      missingStorageIds.add(effectiveNowPlaying.trackId);
    }
    for (const q of activeQueue) {
      if (q.source === "upload" && !q.storagePath && typeof q.trackId === "string") {
        missingStorageIds.add(q.trackId);
      }
    }
    if (missingStorageIds.size > 0) {
      try {
        const { data: uploadRows } = await admin
          .from("tracks")
          .select("id, storage_path")
          .in("id", Array.from(missingStorageIds));
        if (uploadRows && uploadRows.length > 0) {
          const storageById = new Map(uploadRows.map((r) => [r.id, r.storage_path ?? null]));
          if (
            effectiveNowPlaying &&
            typeof effectiveNowPlaying.trackId === "string" &&
            !effectiveNowPlaying.storagePath
          ) {
            const sp = storageById.get(effectiveNowPlaying.trackId);
            if (sp) effectiveNowPlaying.storagePath = sp;
          }
          for (const q of activeQueue) {
            if (typeof q.trackId === "string" && !q.storagePath) {
              const sp = storageById.get(q.trackId);
              if (sp) q.storagePath = sp;
            }
          }
        }
      } catch {
        // Non-blocking storagePath hydration
      }
    }

    const resolvedTvMuted = Boolean(
      displayConfig.tvMuted ?? curTrackMeta.tvMuted ?? true,
    );

    const nowMeta = effectiveNowPlaying ? resolveMeta(effectiveNowPlaying) : null;
    let activeDuel = partyConfig.activeDuel ?? null;
    if (
      activeDuel &&
      typeof activeDuel === "object" &&
      typeof (activeDuel as { startedAt?: number }).startedAt === "number"
    ) {
      const d = activeDuel as { startedAt: number; durationSeconds?: number };
      if (nowMs - d.startedAt > ((d.durationSeconds || 30) + 6) * 1000) {
        activeDuel = null;
      }
    }
    let activeRoulette = partyConfig.activeRoulette ?? null;
    if (
      activeRoulette &&
      typeof activeRoulette === "object" &&
      typeof (activeRoulette as { startedAt?: number }).startedAt === "number"
    ) {
      const r = activeRoulette as { startedAt: number };
      if (nowMs - r.startedAt > 16000) {
        activeRoulette = null;
      }
    }
    // Only show the vote-to-skip badge while the voted song is still playing
    const activeSkipVote = resolveActiveSkipVoteForTrack(
      partyConfig.activeSkipVote ?? null,
      nowPlayingTrack,
      nowMs,
    );

    const responsePayload = {
      ok: true,
      venue: {
        id: venue.id,
        name: venue.name,
        slug: venue.slug,
        venueType: partyConfig.venueType,
      },
      partyConfig: {
        ...partyConfig,
        activeDuel,
        activeRoulette,
        activeSkipVote,
      },
      activeDuel,
      activeRoulette,
      activeSkipVote,
      isOpen: rawState.night ? (rawState.night as Record<string, unknown>).status === "open" : false,
      playback: {
        isPaused: isPausedFlag,
        volume: Number(playState?.volume ?? 85),
        isMuted: resolvedTvMuted,
        tvMuted: resolvedTvMuted,
        cabinaMuted: Boolean(playState?.is_muted),
        karaokeMode: Boolean(playState?.karaoke_mode),
        lastCommand: playState?.last_command ?? null,
        commandSeq: playState?.command_seq ?? 0,
        seekSeq,
        positionSeconds: livePositionSeconds,
        anchorPositionSeconds: anchorPos,
        anchorTimestampMs: anchorMs,
        serverTimeMs: nowMs,
        displayConfig: {
          ...displayConfig,
          tvMuted: resolvedTvMuted,
        },
      },
      liveDedication: isCurrentDedActive && currentDed?.dedication
        ? {
            guestName: currentDed.guestName ?? null,
            message: currentDed.dedication,
            style: partyConfig.dedicationStyle || "neon",
            repeats: partyConfig.dedicationRepeats ?? 2,
            timestamp: currentDed.timestamp ?? nowMs,
          }
        : null,
      nowPlaying: effectiveNowPlaying
        ? {
            id: String(effectiveNowPlaying.itemId || effectiveNowPlaying.id || ""),
            title: String(effectiveNowPlaying.title || "Sin título"),
            artist: String(effectiveNowPlaying.artist || "Desconocido"),
            source:
              effectiveNowPlaying.source === "upload" || effectiveNowPlaying.source === "spotify"
                ? effectiveNowPlaying.source
                : "youtube",
            youtubeVideoId: effectiveNowPlaying.youtubeVideoId ? String(effectiveNowPlaying.youtubeVideoId) : null,
            storagePath:
              typeof effectiveNowPlaying.storagePath === "string" && effectiveNowPlaying.storagePath
                ? effectiveNowPlaying.storagePath
                : typeof effectiveNowPlaying.storage_path === "string" && effectiveNowPlaying.storage_path
                  ? effectiveNowPlaying.storage_path
                  : null,
            thumbnailUrl: effectiveNowPlaying.thumbnailUrl ? String(effectiveNowPlaying.thumbnailUrl) : null,
            durationSeconds: Number(effectiveNowPlaying.durationSeconds ?? 210),
            voteCount: sanitizeVoteCount(effectiveNowPlaying.voteCount),
            isKaraoke: nowMeta?.isKaraoke ?? false,
            guestName: nowMeta?.guestName ?? null,
            dedication: nowMeta?.dedication ?? null,
          }
        : null,
      queue: activeQueue.map((item, idx) => {
        const meta = resolveMeta(item as unknown as Record<string, unknown>);
        return {
          id: item.id,
          title: item.title,
          artist: item.artist,
          source: item.source === "upload" || item.source === "spotify" ? item.source : "youtube",
          youtubeVideoId: item.youtubeVideoId,
          storagePath: item.storagePath ?? null,
          thumbnailUrl: item.thumbnailUrl,
          durationSeconds: item.durationSeconds,
          voteCount: sanitizeVoteCount(item.voteCount),
          position: idx + 1,
          isKaraoke: meta.isKaraoke,
          guestName: meta.guestName,
          dedication: meta.dedication,
        };
      }),
      proposals: candidateProposals.map((item) => {
        const meta = resolveMeta(item as unknown as Record<string, unknown>);
        return {
          id: item.id,
          title: item.title,
          artist: item.artist,
          youtubeVideoId: item.youtubeVideoId,
          thumbnailUrl: item.thumbnailUrl,
          voteCount: sanitizeVoteCount(item.voteCount),
          neededVotes: effectiveThreshold,
          isKaraoke: meta.isKaraoke,
          guestName: meta.guestName,
          dedication: meta.dedication,
        };
      }),
      clientUrl,
      syncConfig: isLocal
        ? {
            cloudWsUrl: null,
            lanPort:
              Number(
                process.env.PONELEPLAY_LAN_PORT ||
                  process.env.PORT ||
                  process.env.NEXT_PUBLIC_LAN_HUB_PORT ||
                  3000,
              ) || 3000,
          }
        : {
            cloudWsUrl:
              (
                process.env.NEXT_PUBLIC_SYNC_WS_URL ||
                process.env.SYNC_HTTP_URL ||
                (process.env.NODE_ENV === "production"
                  ? "https://poneleplay-sync.martinsgons709.workers.dev"
                  : "")
              )
                .trim()
                .replace(/\/+$/, "")
                .replace(/^https:\/\//i, "wss://")
                .replace(/^http:\/\//i, "ws://") || null,
            lanPort: Number(process.env.NEXT_PUBLIC_LAN_HUB_PORT || 4321) || 4321,
          },
      serverTime: new Date().toISOString(),
    };

    setCachedTvFeed(cacheKey, responsePayload);

    return NextResponse.json(
      responsePayload,
      {
        headers: {
          "Cache-Control": "no-store, max-age=0",
          "Access-Control-Allow-Origin": "*",
        },
      },
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "server_error" },
      { status: 500 },
    );
  }
}

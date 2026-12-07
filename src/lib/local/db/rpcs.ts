import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CODE_ALPHABET, CODE_LENGTH } from "../../domain/codes";
import { DEFAULT_EXPLICIT_KEYWORDS, findExplicitKeyword } from "../../domain/explicit";
import {
  DEFAULT_BAR_PARTY_CONFIG,
  DEFAULT_PARTY_CONFIG,
  resolveEffectiveQueueThreshold,
  resolveProposalQueueMode,
  type PartyConfig,
} from "../../domain/party";
import { runInTransaction } from "./connection";
import { ensureDbSchemaReady } from "./rpc-schema";
import { createLocalLicensePolicyHook } from "../license/license-service";

export interface LocalRpcError {
  message: string;
  code?: string;
}

export interface LocalRpcResult {
  data: unknown;
  error: LocalRpcError | null;
}

export interface LocalRpcContext {
  ownerId?: string | null;
  authUserId?: string | null;
  participantKey?: string | null;
}

export interface LocalLicensePolicyHook {
  assertCanPairPlayer?: (db: DatabaseSync, venueId: string) => void;
  assertCanJoinGuest?: (
    db: DatabaseSync,
    nightSessionId: string,
    participantKey: string,
  ) => void;
  assertCanOpenNight?: (db: DatabaseSync, venueId: string) => void;
  onClockRollbackDetected?: (db: DatabaseSync) => void;
}

const DEFAULT_LICENSE_POLICY_HOOK: LocalLicensePolicyHook = {};
const ENFORCED_LOCAL_LICENSE_POLICY_HOOK: LocalLicensePolicyHook = createLocalLicensePolicyHook();

let activeLicensePolicyHook: LocalLicensePolicyHook = ENFORCED_LOCAL_LICENSE_POLICY_HOOK;

/**
 * Registers the optional license policy enforcement hook (wired by Task 7 without circular imports).
 */
export function setLocalLicensePolicyHook(hook: LocalLicensePolicyHook): void {
  activeLicensePolicyHook = hook;
}

/**
 * Restores the default Task 7 offline Ed25519 license policy enforcement hook.
 */
export function registerLocalLicensePolicyHook(): void {
  activeLicensePolicyHook = ENFORCED_LOCAL_LICENSE_POLICY_HOOK;
}

/**
 * Resets the license policy hook to the default allow-all implementation.
 */
export function resetLocalLicensePolicyHook(): void {
  activeLicensePolicyHook = DEFAULT_LICENSE_POLICY_HOOK;
}

export function getLocalLicensePolicyHook(): LocalLicensePolicyHook {
  return activeLicensePolicyHook;
}

class RpcSqlError extends Error {
  readonly code: string;
  constructor(message: string, code = "P0001") {
    super(message);
    this.code = code;
  }
}

interface VenueRow {
  id: string;
  owner_id: string;
  name: string;
  slug: string;
  accent_color: string;
  logo_url: string | null;
  join_message: string | null;
  created_at: string;
}

interface NightRow {
  id: string;
  venue_id: string;
  status: "open" | "closed";
  opened_by_kind: string;
  opened_by_id: string | null;
  opened_at: string;
  closed_at: string | null;
  current_round_started_at: string | null;
  current_round_number: number | null;
}

interface VenueSettingsRow {
  venue_id: string;
  explicit_filter_enabled: number;
  explicit_keywords: string;
  max_song_duration_seconds: number;
  max_proposals_per_participant: number;
  default_credits_per_code: number;
  max_credits_per_code: number;
  max_queue_size: number;
  proposals_enabled: number;
  voting_round_seconds: number;
  voting_rounds_enabled: number;
  voting_mode: string;
  venue_type: "bar" | "party";
  party_mode: "democratic" | "hybrid_turbo" | "party_games";
  party_votes_per_guest: number;
  party_min_votes_to_queue: number;
  allow_dedications: number;
  dedication_repeats: number;
  dedication_style: string;
  allow_guest_karaoke: number;
  turbo_cooldown_seconds: number;
  audio_routing: string;
}

interface ParticipantRow {
  id: string;
  venue_id: string;
  night_session_id: string;
  auth_user_id: string;
  credits_balance: number;
  proposals_used: number;
  last_proposed_at: string | null;
  created_at: string;
  last_seen_at: string;
}

interface PlaybackStateRow {
  venue_id: string;
  is_paused: number;
  volume: number;
  is_muted: number;
  karaoke_mode: number;
  audio_routing: string;
  current_track: string | null;
  last_command: string | null;
  command_seq: number;
  updated_at: string;
}

const DEFAULT_DISPLAY_CONFIG = {
  mode: "VIDEO",
  showQueue: true,
  showProposals: true,
  theme: "neon",
  scale: "normal",
};

function nowIso(): string {
  return new Date().toISOString();
}

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function hashPin(pin: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(pin, salt, 32).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

function generateCryptoCode(): string {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function strParam(params: Record<string, unknown>, key: string): string {
  const val = params[key];
  return typeof val === "string" ? val : val == null ? "" : String(val);
}

function optionalStrParam(params: Record<string, unknown>, key: string): string | null {
  const val = params[key];
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function resolveParticipantKey(
  params: Record<string, unknown>,
  context?: LocalRpcContext,
): string {
  return (
    optionalStrParam(params, "p_participant_key") ??
    optionalStrParam(params, "p_auth_user_id") ??
    context?.participantKey?.trim() ??
    context?.authUserId?.trim() ??
    "local-default-guest"
  );
}

function resolveVenueForOwnerAction(
  db: DatabaseSync,
  params: Record<string, unknown>,
  context?: LocalRpcContext,
): VenueRow | undefined {
  const venueId = optionalStrParam(params, "p_venue_id");
  const venueSlug = optionalStrParam(params, "p_venue_slug");
  const ownerId = optionalStrParam(params, "p_owner_id") ?? context?.ownerId ?? null;

  let venue: VenueRow | undefined;
  if (venueId) {
    venue = db.prepare("SELECT * FROM venues WHERE id = ? LIMIT 1").get(venueId) as
      | VenueRow
      | undefined;
  } else if (venueSlug) {
    venue = db.prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1").get(venueSlug) as
      | VenueRow
      | undefined;
  } else if (ownerId) {
    venue = db.prepare("SELECT * FROM venues WHERE owner_id = ? LIMIT 1").get(ownerId) as
      | VenueRow
      | undefined;
  } else {
    venue = db
      .prepare("SELECT * FROM venues ORDER BY created_at ASC LIMIT 1")
      .get() as VenueRow | undefined;
  }

  if (venue && context?.ownerId && venue.owner_id !== context.ownerId) {
    return undefined;
  }
  return venue;
}

function findParticipantInOpenNight(
  db: DatabaseSync,
  params: Record<string, unknown>,
  context?: LocalRpcContext,
): ParticipantRow | undefined {
  const participantId = optionalStrParam(params, "p_participant_id");
  const venueSlug = optionalStrParam(params, "p_venue_slug");

  if (participantId) {
    return db
      .prepare(
        `SELECT p.*
         FROM participants p
         JOIN night_sessions ns ON ns.id = p.night_session_id
         WHERE p.id = ? AND ns.status = 'open'
         LIMIT 1`,
      )
      .get(participantId) as ParticipantRow | undefined;
  }

  const key = resolveParticipantKey(params, context);
  if (venueSlug) {
    return db
      .prepare(
        `SELECT p.*
         FROM participants p
         JOIN night_sessions ns ON ns.id = p.night_session_id
         JOIN venues v ON v.id = p.venue_id
         WHERE p.auth_user_id = ? AND ns.status = 'open' AND v.slug = ?
         ORDER BY p.created_at DESC
         LIMIT 1`,
      )
      .get(key, venueSlug) as ParticipantRow | undefined;
  }

  return db
    .prepare(
      `SELECT p.*
       FROM participants p
       JOIN night_sessions ns ON ns.id = p.night_session_id
       WHERE p.auth_user_id = ? AND ns.status = 'open'
       ORDER BY p.created_at DESC
       LIMIT 1`,
    )
    .get(key) as ParticipantRow | undefined;
}

function resolveVenuePartyConfig(
  db: DatabaseSync,
  venue: Pick<VenueRow, "id" | "accent_color" | "join_message">,
  preloadedSettings?: VenueSettingsRow,
): PartyConfig {
  const settings =
    preloadedSettings ??
    (db
      .prepare("SELECT * FROM venue_settings WHERE venue_id = ? LIMIT 1")
      .get(venue.id) as VenueSettingsRow | undefined);

  const inferredPartyFromVenue =
    venue.accent_color?.toUpperCase() === "#EC4899" ||
    Boolean(venue.join_message && venue.join_message.toLowerCase().includes("fiesta"));

  const config: PartyConfig = inferredPartyFromVenue
    ? { ...DEFAULT_PARTY_CONFIG }
    : { ...DEFAULT_BAR_PARTY_CONFIG };

  if (settings) {
    config.venueType =
      settings.venue_type === "party"
        ? "party"
        : inferredPartyFromVenue
          ? "party"
          : "bar";
    if (
      settings.party_mode === "democratic" ||
      settings.party_mode === "hybrid_turbo" ||
      settings.party_mode === "party_games"
    ) {
      config.partyMode = settings.party_mode;
    }
    config.votesPerGuest = Math.max(
      0,
      Math.floor(Number(settings.party_votes_per_guest ?? config.votesPerGuest)),
    );
    config.minVotesToQueue = Math.max(
      1,
      Math.floor(Number(settings.party_min_votes_to_queue ?? config.minVotesToQueue)),
    );
    config.allowDedications = Boolean(settings.allow_dedications);
    config.dedicationRepeats = Math.max(
      0,
      Math.floor(Number(settings.dedication_repeats ?? config.dedicationRepeats ?? 2)),
    );
    if (
      settings.dedication_style === "neon" ||
      settings.dedication_style === "gold" ||
      settings.dedication_style === "cyber" ||
      settings.dedication_style === "minimal" ||
      settings.dedication_style === "love"
    ) {
      config.dedicationStyle = settings.dedication_style;
    }
    config.allowGuestKaraoke = Boolean(settings.allow_guest_karaoke);
    config.turboCooldownSeconds = Math.max(
      1,
      Math.floor(Number(settings.turbo_cooldown_seconds ?? config.turboCooldownSeconds)),
    );
  }

  const cfgRow = db
    .prepare(
      `SELECT description
       FROM venue_playlists
       WHERE venue_id = ? AND name = '__party_config__'
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 1`,
    )
    .get(venue.id) as { description?: string | null } | undefined;

  const cfg = parseJsonObject(cfgRow?.description);
  if (cfg) {
    if (cfg.venueType === "party" || cfg.venueType === "bar") {
      config.venueType = cfg.venueType;
    }
    if (
      cfg.partyMode === "democratic" ||
      cfg.partyMode === "hybrid_turbo" ||
      cfg.partyMode === "party_games"
    ) {
      config.partyMode = cfg.partyMode;
    }
    if (typeof cfg.votesPerGuest === "number" && Number.isFinite(cfg.votesPerGuest)) {
      config.votesPerGuest = Math.max(0, Math.floor(cfg.votesPerGuest));
    }
    if (typeof cfg.minVotesToQueue === "number" && Number.isFinite(cfg.minVotesToQueue)) {
      config.minVotesToQueue = Math.max(1, Math.floor(cfg.minVotesToQueue));
    }
    if (
      cfg.proposalQueueMode === "direct" ||
      cfg.proposalQueueMode === "votes" ||
      cfg.proposalQueueMode === "manual"
    ) {
      config.proposalQueueMode = cfg.proposalQueueMode;
    }
    if (typeof cfg.allowDedications === "boolean") {
      config.allowDedications = cfg.allowDedications;
    }
    if (typeof cfg.dedicationRepeats === "number" && Number.isFinite(cfg.dedicationRepeats)) {
      config.dedicationRepeats = Math.max(0, Math.floor(cfg.dedicationRepeats));
    }
    if (
      cfg.dedicationStyle === "neon" ||
      cfg.dedicationStyle === "gold" ||
      cfg.dedicationStyle === "cyber" ||
      cfg.dedicationStyle === "minimal" ||
      cfg.dedicationStyle === "love"
    ) {
      config.dedicationStyle = cfg.dedicationStyle;
    }
    if (typeof cfg.allowGuestKaraoke === "boolean") {
      config.allowGuestKaraoke = cfg.allowGuestKaraoke;
    }
    if (typeof cfg.turboCooldownSeconds === "number" && Number.isFinite(cfg.turboCooldownSeconds)) {
      config.turboCooldownSeconds = Math.max(1, Math.floor(cfg.turboCooldownSeconds));
    }
    if (typeof cfg.skipVoteEnabled === "boolean") {
      config.skipVoteEnabled = cfg.skipVoteEnabled;
    }
    if (
      typeof cfg.skipVotesThreshold === "number" &&
      Number.isFinite(cfg.skipVotesThreshold) &&
      cfg.skipVotesThreshold >= 1
    ) {
      config.skipVotesThreshold = Math.floor(cfg.skipVotesThreshold);
    }
    if ("activeSkipVote" in cfg) {
      config.activeSkipVote = (cfg.activeSkipVote as PartyConfig["activeSkipVote"]) ?? null;
    }
    if ("activeDuel" in cfg) {
      config.activeDuel = (cfg.activeDuel as PartyConfig["activeDuel"]) ?? null;
    }
    if ("activeRoulette" in cfg) {
      config.activeRoulette = (cfg.activeRoulette as PartyConfig["activeRoulette"]) ?? null;
    }
  }

  return config;
}

function getEffectiveVoteThreshold(db: DatabaseSync, venueId: string): number {
  const venue = db
    .prepare("SELECT id, accent_color, join_message FROM venues WHERE id = ? LIMIT 1")
    .get(venueId) as Pick<VenueRow, "id" | "accent_color" | "join_message"> | undefined;
  if (!venue) return 5;
  const partyConfig = resolveVenuePartyConfig(db, venue);
  return resolveEffectiveQueueThreshold(partyConfig);
}

function clearPlaybackCurrentTrackIfMatching(
  db: DatabaseSync,
  venueId: string,
  nightSessionId: string,
  itemId: string,
  trackId: string,
  ts: string,
): void {
  const pb = db
    .prepare("SELECT current_track FROM venue_playback_state WHERE venue_id = ? LIMIT 1")
    .get(venueId) as { current_track: string | null } | undefined;
  if (!pb?.current_track) return;

  const cur = parseJsonObject(pb.current_track);
  const stillPlaying = db
    .prepare("SELECT id FROM queue_items WHERE night_session_id = ? AND status = 'playing' LIMIT 1")
    .get(nightSessionId) as { id: string } | undefined;

  const matchesItem =
    cur !== null &&
    (String(cur.itemId ?? "") === itemId ||
      (!stillPlaying && String(cur.trackId ?? "") === trackId));

  if (!stillPlaying || matchesItem) {
    db.prepare(
      "UPDATE venue_playback_state SET current_track = NULL, updated_at = ? WHERE venue_id = ?",
    ).run(ts, venueId);
  }
}

function sanitizeVoteCount(voteCount: number | null | undefined): number {
  const n = Number(voteCount ?? 0);
  if (!Number.isFinite(n) || n < 0 || n >= 9999) return 0;
  return n;
}

function resolveOrCreatePlaybackTrack(
  db: DatabaseSync,
  venueId: string,
  trackObj: Record<string, unknown>,
): string {
  const title = String(trackObj.title ?? "").trim();
  const artist = String(trackObj.artist ?? "YouTube").trim() || "YouTube";
  const ytId =
    typeof trackObj.youtubeVideoId === "string" && trackObj.youtubeVideoId.trim()
      ? trackObj.youtubeVideoId.trim()
      : null;
  const storagePath =
    typeof trackObj.storagePath === "string" && trackObj.storagePath.trim()
      ? trackObj.storagePath.trim()
      : null;
  const sourceRaw = typeof trackObj.source === "string" ? trackObj.source : "";
  const source: "youtube" | "upload" | "spotify" =
    sourceRaw === "upload" || sourceRaw === "spotify"
      ? sourceRaw
      : storagePath
        ? "upload"
        : "youtube";

  let existingId: string | undefined;
  if (typeof trackObj.trackId === "string" && trackObj.trackId.trim()) {
    const byId = db
      .prepare("SELECT id FROM tracks WHERE id = ? AND venue_id = ? LIMIT 1")
      .get(trackObj.trackId.trim(), venueId) as { id: string } | undefined;
    existingId = byId?.id;
  }

  if (!existingId && ytId) {
    const byYt = db
      .prepare("SELECT id FROM tracks WHERE venue_id = ? AND youtube_video_id = ? LIMIT 1")
      .get(venueId, ytId) as { id: string } | undefined;
    existingId = byYt?.id;
  }

  if (!existingId && title) {
    const byTitle = db
      .prepare(
        "SELECT id FROM tracks WHERE venue_id = ? AND lower(title) = lower(?) AND lower(artist) = lower(?) LIMIT 1",
      )
      .get(venueId, title, artist) as { id: string } | undefined;
    existingId = byTitle?.id;
  }

  if (existingId) {
    return existingId;
  }

  const newId = crypto.randomUUID();
  const durationSeconds = Number(trackObj.durationSeconds ?? 210);
  const thumbnailUrl =
    typeof trackObj.thumbnailUrl === "string" ? trackObj.thumbnailUrl : null;
  const dedupeKey =
    source === "upload" && storagePath
      ? `file:${storagePath}`
      : `yt:${ytId ?? crypto.randomUUID()}`;

  db.prepare(
    `INSERT INTO tracks (
      id, venue_id, source, title, artist, duration_seconds, thumbnail_url,
      youtube_video_id, storage_path, dedupe_key, created_by_kind
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'owner')`,
  ).run(
    newId,
    venueId,
    source,
    title,
    artist,
    Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.floor(durationSeconds) : 210,
    thumbnailUrl,
    source === "youtube" ? ytId : null,
    source === "upload" ? storagePath : null,
    dedupeKey,
  );

  return newId;
}

function recordStaffAction(
  db: DatabaseSync,
  input: {
    venueId: string;
    nightSessionId?: string | null;
    actorKind: "owner" | "staff" | "system";
    actorId?: string | null;
    action: string;
    payload?: Record<string, unknown>;
  },
): void {
  db.prepare(
    `INSERT INTO staff_actions (
      id, venue_id, night_session_id, actor_kind, actor_id, action, payload, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    crypto.randomUUID(),
    input.venueId,
    input.nightSessionId ?? null,
    input.actorKind,
    input.actorId ?? null,
    input.action,
    JSON.stringify(input.payload ?? {}),
    nowIso(),
  );
}

function resolveVotingRoundInternal(
  db: DatabaseSync,
  venueSlug: string,
  force: boolean,
): Record<string, unknown> {
  const venue = db
    .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
    .get(venueSlug) as VenueRow | undefined;
  if (!venue) {
    return { ok: false, error: "venue_not_found" };
  }

  const night = db
    .prepare(
      "SELECT * FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
    )
    .get(venue.id) as NightRow | undefined;
  if (!night) {
    return { ok: false, error: "no_active_night" };
  }

  const settings = db
    .prepare("SELECT voting_round_seconds FROM venue_settings WHERE venue_id = ? LIMIT 1")
    .get(venue.id) as { voting_round_seconds?: number } | undefined;

  const roundDuration = settings?.voting_round_seconds ?? 180;
  const threshold = getEffectiveVoteThreshold(db, venue.id);
  const startedMs = Date.parse(night.current_round_started_at ?? night.opened_at);
  const elapsedSeconds = Number.isNaN(startedMs)
    ? 0
    : Math.max(0, Math.floor((Date.now() - startedMs) / 1000));

  if (!force && elapsedSeconds < roundDuration) {
    return {
      ok: true,
      resolved: false,
      roundNumber: night.current_round_number ?? 1,
      remainingSeconds: Math.max(0, roundDuration - elapsedSeconds),
    };
  }

  const topCandidate = db
    .prepare(
      `SELECT qi.*, t.title, t.artist
       FROM queue_items qi
       JOIN tracks t ON t.id = qi.track_id
       WHERE qi.night_session_id = ?
         AND (
           qi.status = 'proposed'
           OR (qi.status = 'queued' AND qi.vote_count > 0 AND qi.vote_count < ?)
         )
       ORDER BY qi.vote_count DESC, qi.created_at ASC
       LIMIT 1`,
    )
    .get(night.id, threshold) as
    | {
        id: string;
        vote_count: number;
        title: string;
        artist: string;
      }
    | undefined;

  const ts = nowIso();
  if (topCandidate) {
    const promotedVotes = Math.max(topCandidate.vote_count, threshold);
    db.prepare("UPDATE queue_items SET status = 'queued', vote_count = ? WHERE id = ?").run(
      promotedVotes,
      topCandidate.id,
    );

    const nextRound = (night.current_round_number ?? 1) + 1;
    db.prepare(
      "UPDATE night_sessions SET current_round_started_at = ?, current_round_number = ? WHERE id = ?",
    ).run(ts, nextRound, night.id);

    return {
      ok: true,
      resolved: true,
      promoted: true,
      promotedItem: {
        id: topCandidate.id,
        title: topCandidate.title,
        artist: topCandidate.artist,
        voteCount: promotedVotes,
      },
      nextRoundNumber: nextRound,
      durationSeconds: roundDuration,
    };
  }

  db.prepare("UPDATE night_sessions SET current_round_started_at = ? WHERE id = ?").run(
    ts,
    night.id,
  );

  return {
    ok: true,
    resolved: true,
    promoted: false,
    reason: "no_candidates",
    roundNumber: night.current_round_number ?? 1,
    durationSeconds: roundDuration,
  };
}

interface JoinedQueueRow {
  id: string;
  track_id: string;
  title: string;
  artist: string;
  source: string;
  duration_seconds: number | null;
  youtube_video_id: string | null;
  storage_path: string | null;
  thumbnail_url: string | null;
  vote_count: number;
  created_at: string;
  started_at: string | null;
  status: string;
  guest_name: string | null;
  dedication: string | null;
  is_karaoke: number;
}

function fetchJoinedQueueItems(
  db: DatabaseSync,
  nightId: string,
  status: "playing" | "queued" | "proposed",
  limit?: number,
): JoinedQueueRow[] {
  const limitSql = typeof limit === "number" ? " LIMIT ?" : "";
  const sql = `SELECT qi.id, qi.track_id, qi.vote_count, qi.created_at, qi.started_at, qi.status,
                      qi.guest_name, qi.dedication, qi.is_karaoke,
                      t.title, t.artist, t.source, t.duration_seconds, t.youtube_video_id,
                      t.storage_path, t.thumbnail_url
               FROM queue_items qi
               JOIN tracks t ON t.id = qi.track_id
               WHERE qi.night_session_id = ? AND qi.status = ?
               ORDER BY qi.vote_count DESC, qi.created_at ASC${limitSql}`;
  const stmt = db.prepare(sql);
  return (
    typeof limit === "number" ? stmt.all(nightId, status, limit) : stmt.all(nightId, status)
  ) as unknown as JoinedQueueRow[];
}

function mapQueueViewItem(
  db: DatabaseSync,
  nightId: string,
  participantId: string | null,
  row: JoinedQueueRow,
): Record<string, unknown> {
  let myVote = false;
  if (participantId) {
    const voteRow = db
      .prepare(
        "SELECT 1 FROM votes WHERE night_session_id = ? AND participant_id = ? AND queue_item_id = ? LIMIT 1",
      )
      .get(nightId, participantId, row.id);
    myVote = Boolean(voteRow);
  }

  return {
    id: row.id,
    trackId: row.track_id,
    title: row.title,
    artist: row.artist,
    source: row.source,
    durationSeconds: row.duration_seconds,
    youtubeVideoId: row.youtube_video_id,
    storagePath: row.storage_path,
    thumbnailUrl: row.thumbnail_url,
    voteCount: sanitizeVoteCount(row.vote_count),
    createdAt: row.status === "playing" ? (row.started_at ?? row.created_at) : row.created_at,
    status: row.status,
    guestName: row.guest_name ?? null,
    dedication: row.dedication ?? null,
    isKaraoke: Boolean(row.is_karaoke),
    myVote,
  };
}

type RpcHandler = (
  db: DatabaseSync,
  params: Record<string, unknown>,
  context?: LocalRpcContext,
) => unknown;

const SPEC_RPC_HANDLERS: Record<string, RpcHandler> = {
  // 1. get_night_state
  get_night_state(db, params, context) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const venue = db
      .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
      .get(venueSlug) as VenueRow | undefined;
    if (!venue) {
      throw new RpcSqlError("venue_not_found");
    }

    const settings = db
      .prepare("SELECT * FROM venue_settings WHERE venue_id = ? LIMIT 1")
      .get(venue.id) as VenueSettingsRow | undefined;
    const partyConfig = resolveVenuePartyConfig(db, venue, settings);

    let night = db
      .prepare(
        "SELECT * FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
      )
      .get(venue.id) as NightRow | undefined;

    const playerRow = db
      .prepare(
        "SELECT max(last_seen_at) AS last_seen_at FROM player_devices WHERE venue_id = ? AND revoked_at IS NULL",
      )
      .get(venue.id) as { last_seen_at: string | null } | undefined;

    const playback = db
      .prepare("SELECT * FROM venue_playback_state WHERE venue_id = ? LIMIT 1")
      .get(venue.id) as PlaybackStateRow | undefined;

    const threshold = resolveEffectiveQueueThreshold(partyConfig);
    const roundDuration = settings?.voting_round_seconds ?? 180;
    const roundsEnabled = settings ? Boolean(settings.voting_rounds_enabled) : true;

    let roundElapsed = 0;
    let me: Record<string, unknown> | null = null;
    let participantId: string | null = null;
    let nowPlaying: Record<string, unknown> | null = null;
    let queue: Array<Record<string, unknown>> = [];
    let candidates: Array<Record<string, unknown>> = [];
    let topCandidateId: string | null = null;
    let totalCandidates = 0;

    if (night) {
      const startedMs = Date.parse(night.current_round_started_at ?? night.opened_at);
      roundElapsed = Number.isNaN(startedMs)
        ? 0
        : Math.max(0, Math.floor((Date.now() - startedMs) / 1000));

      if (roundsEnabled && roundElapsed >= roundDuration) {
        runInTransaction(db, () => {
          resolveVotingRoundInternal(db, venue.slug, false);
        });
        night = db
          .prepare("SELECT * FROM night_sessions WHERE id = ? LIMIT 1")
          .get(night.id) as NightRow | undefined;
        if (!night) {
          throw new RpcSqlError("night_not_open");
        }
        const refreshedMs = Date.parse(night.current_round_started_at ?? night.opened_at);
        roundElapsed = Number.isNaN(refreshedMs)
          ? 0
          : Math.max(0, Math.floor((Date.now() - refreshedMs) / 1000));
      }

      const explicitParticipantId = optionalStrParam(params, "p_participant_id");
      const participant = explicitParticipantId
        ? (db
            .prepare("SELECT * FROM participants WHERE id = ? AND night_session_id = ? LIMIT 1")
            .get(explicitParticipantId, night.id) as ParticipantRow | undefined)
        : (db
            .prepare(
              "SELECT * FROM participants WHERE night_session_id = ? AND auth_user_id = ? LIMIT 1",
            )
            .get(night.id, resolveParticipantKey(params, context)) as ParticipantRow | undefined);

      if (participant) {
        participantId = participant.id;
        me = {
          participantId: participant.id,
          credits: participant.credits_balance,
          proposalsUsed: participant.proposals_used,
          lastProposedAt: participant.last_proposed_at ?? null,
        };
      }

      const playingRow = fetchJoinedQueueItems(db, night.id, "playing", 1)[0];

      if (playingRow) {
        nowPlaying = mapQueueViewItem(db, night.id, participantId, playingRow);
      } else if (playback?.current_track) {
        const pbUpdatedMs = playback.updated_at ? Date.parse(playback.updated_at) : NaN;
        const nightOpenedMs = night.opened_at ? Date.parse(night.opened_at) : NaN;
        const isCurrentNight =
          Number.isNaN(pbUpdatedMs) || Number.isNaN(nightOpenedMs) || pbUpdatedMs >= nightOpenedMs;

        const cur = isCurrentNight ? parseJsonObject(playback.current_track) : null;
        if (cur && typeof cur.title === "string" && cur.title.trim()) {
          const curItemId = typeof cur.itemId === "string" ? cur.itemId : "";
          const refItem = curItemId
            ? (db
                .prepare("SELECT status FROM queue_items WHERE id = ? AND night_session_id = ? LIMIT 1")
                .get(curItemId, night.id) as { status: string } | undefined)
            : undefined;
          if (!refItem || refItem.status === "playing") {
            const src =
              cur.source === "youtube" || cur.source === "upload" || cur.source === "spotify"
                ? cur.source
                : "youtube";
            nowPlaying = {
              id: String(cur.itemId ?? "now-playing-manual"),
              trackId: String(cur.trackId ?? "00000000-0000-0000-0000-000000000000"),
              title: cur.title,
              artist: String(cur.artist ?? "YouTube"),
              source: src,
              durationSeconds: Number(cur.durationSeconds ?? 210),
              youtubeVideoId: cur.youtubeVideoId ?? null,
              storagePath: cur.storagePath ?? null,
              thumbnailUrl: cur.thumbnailUrl ?? null,
              voteCount: sanitizeVoteCount(Number(cur.voteCount ?? 0)),
              createdAt: playback.updated_at ?? nowIso(),
              status: "playing",
              myVote: false,
            };
          }
        }
      }

      queue = fetchJoinedQueueItems(db, night.id, "queued").map((r) =>
        mapQueueViewItem(db, night!.id, participantId, r),
      );

      candidates = fetchJoinedQueueItems(db, night.id, "proposed").map((r) =>
        mapQueueViewItem(db, night!.id, participantId, r),
      );

      const topRow = db
        .prepare(
          `SELECT id FROM queue_items
           WHERE night_session_id = ?
             AND (status = 'proposed' OR (status = 'queued' AND vote_count > 0 AND vote_count < ?))
           ORDER BY vote_count DESC, created_at ASC
           LIMIT 1`,
        )
        .get(night.id, threshold) as { id: string } | undefined;
      topCandidateId = topRow?.id ?? null;

      const countRow = db
        .prepare(
          `SELECT count(*) AS c FROM queue_items
           WHERE night_session_id = ?
             AND (status = 'proposed' OR (status = 'queued' AND vote_count > 0 AND vote_count < ?))`,
        )
        .get(night.id, threshold) as { c: number };
      totalCandidates = Number(countRow?.c ?? 0);
    }

    return {
      venue: {
        id: venue.id,
        slug: venue.slug,
        name: venue.name,
        accentColor: venue.accent_color || "#6366F1",
        logoUrl: venue.logo_url ?? null,
        joinMessage: venue.join_message ?? null,
      },
      night: night
        ? {
            id: night.id,
            status: night.status,
            openedAt: night.opened_at,
          }
        : null,
      nowPlaying,
      queue,
      candidates,
      votingRound: night
        ? {
            enabled: roundsEnabled,
            durationSeconds: roundDuration,
            roundNumber: Math.max(1, night.current_round_number ?? 1),
            startedAt: night.current_round_started_at ?? night.opened_at,
            remainingSeconds: Math.max(0, roundDuration - roundElapsed),
            topCandidateId,
            totalCandidates,
          }
        : null,
      me,
      settings: {
        proposalsEnabled: settings ? Boolean(settings.proposals_enabled) : true,
        explicitFilterEnabled: settings ? Boolean(settings.explicit_filter_enabled) : true,
        maxQueueSize: Math.max(1, settings?.max_queue_size ?? 30),
        maxProposalsPerParticipant: Math.max(0, settings?.max_proposals_per_participant ?? 3),
        maxSongDurationSeconds: Math.max(1, settings?.max_song_duration_seconds ?? 480),
        defaultCreditsPerCode: Math.max(1, settings?.default_credits_per_code ?? 5),
        maxCreditsPerCode: Math.max(1, settings?.max_credits_per_code ?? 50),
        partyConfig,
      },
      partyConfig,
      player: playerRow?.last_seen_at ? { lastSeenAt: playerRow.last_seen_at } : null,
      serverTime: nowIso(),
    };
  },

  // 2. join_night
  join_night(db, params, context) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const participantKey = resolveParticipantKey(params, context);

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
        .get(venueSlug) as VenueRow | undefined;
      if (!venue) {
        throw new RpcSqlError("venue_not_found");
      }

      const night = db
        .prepare(
          "SELECT * FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
        )
        .get(venue.id) as NightRow | undefined;
      if (!night) {
        throw new RpcSqlError("night_closed");
      }

      activeLicensePolicyHook.assertCanJoinGuest?.(db, night.id, participantKey);

      const ts = nowIso();
      const existing = db
        .prepare("SELECT * FROM participants WHERE night_session_id = ? AND auth_user_id = ? LIMIT 1")
        .get(night.id, participantKey) as ParticipantRow | undefined;

      if (existing) {
        db.prepare("UPDATE participants SET last_seen_at = ? WHERE id = ?").run(ts, existing.id);
        return {
          participantId: existing.id,
          credits: existing.credits_balance,
          proposalsUsed: existing.proposals_used,
        };
      }

      const partyConfig = resolveVenuePartyConfig(db, venue);
      const initialCredits =
        partyConfig.venueType === "party"
          ? partyConfig.votesPerGuest > 0
            ? partyConfig.votesPerGuest
            : 99999
          : 0;

      const participantId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO participants (
          id, venue_id, night_session_id, auth_user_id, credits_balance, proposals_used, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(participantId, venue.id, night.id, participantKey, initialCredits, ts, ts);

      return {
        participantId,
        credits: initialCredits,
        proposalsUsed: 0,
      };
    });
  },

  // 3. redeem_code
  redeem_code(db, params, context) {
    const rawCode = strParam(params, "p_code");
    const cleanCode = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (cleanCode.length !== CODE_LENGTH) {
      return { ok: false, error: "invalid" };
    }

    return runInTransaction(db, () => {
      const participant = findParticipantInOpenNight(db, params, context);
      if (!participant) {
        return { ok: false, error: "night_closed" };
      }

      const codeRow = db
        .prepare("SELECT * FROM vote_codes WHERE code = ? AND venue_id = ? LIMIT 1")
        .get(cleanCode, participant.venue_id) as
        | {
            id: string;
            credits: number;
            status: string;
            venue_id: string;
            night_session_id: string;
          }
        | undefined;

      if (!codeRow) {
        return { ok: false, error: "invalid" };
      }

      if (codeRow.night_session_id !== participant.night_session_id || codeRow.status === "expired") {
        return { ok: false, error: "expired" };
      }
      if (codeRow.status === "redeemed") {
        return { ok: false, error: "used" };
      }
      if (codeRow.status !== "active") {
        return { ok: false, error: "invalid" };
      }

      const ts = nowIso();
      db.prepare(
        "UPDATE vote_codes SET status = 'redeemed', redeemed_by_participant_id = ?, redeemed_at = ? WHERE id = ?",
      ).run(participant.id, ts, codeRow.id);

      const newBalance = participant.credits_balance + codeRow.credits;
      db.prepare("UPDATE participants SET credits_balance = ?, last_seen_at = ? WHERE id = ?").run(
        newBalance,
        ts,
        participant.id,
      );

      db.prepare(
        `INSERT INTO credit_transactions (
          id, participant_id, delta, balance_after, reason, vote_code_id, created_at
        ) VALUES (?, ?, ?, ?, 'code_redeem', ?, ?)`,
      ).run(crypto.randomUUID(), participant.id, codeRow.credits, newBalance, codeRow.id, ts);

      return {
        ok: true,
        code: cleanCode,
        credits: codeRow.credits,
        balance: newBalance,
      };
    });
  },

  // 4. propose_track
  propose_track(db, params, context) {
    const trackParam = params.p_track;
    if (!trackParam || typeof trackParam !== "object") {
      return { error: "invalid_track" };
    }
    const trackInput = trackParam as Record<string, unknown>;

    return runInTransaction(db, () => {
      const participant = findParticipantInOpenNight(db, params, context);
      if (!participant) {
        return { error: "night_closed" };
      }

      const night = db
        .prepare("SELECT * FROM night_sessions WHERE id = ? LIMIT 1")
        .get(participant.night_session_id) as NightRow | undefined;
      if (!night || night.status !== "open") {
        return { error: "night_closed" };
      }

      const venue = db
        .prepare("SELECT * FROM venues WHERE id = ? LIMIT 1")
        .get(participant.venue_id) as VenueRow | undefined;
      const settings = db
        .prepare("SELECT * FROM venue_settings WHERE venue_id = ? LIMIT 1")
        .get(participant.venue_id) as VenueSettingsRow | undefined;

      const partyConfig = venue
        ? resolveVenuePartyConfig(db, venue, settings)
        : DEFAULT_BAR_PARTY_CONFIG;
      const proposalsEnabled = settings ? Boolean(settings.proposals_enabled) : true;
      const isParty = partyConfig.venueType === "party";
      const threshold = resolveEffectiveQueueThreshold(partyConfig);
      const maxProposals = Math.max(0, settings?.max_proposals_per_participant ?? 3);
      const maxQueueSize = Math.max(1, settings?.max_queue_size ?? 30);
      const maxSongDuration = Math.max(1, settings?.max_song_duration_seconds ?? 480);
      const explicitFilterEnabled = settings ? Boolean(settings.explicit_filter_enabled) : true;

      let explicitKeywords: readonly string[] = DEFAULT_EXPLICIT_KEYWORDS;
      if (settings?.explicit_keywords) {
        try {
          const parsedKw = JSON.parse(settings.explicit_keywords);
          if (Array.isArray(parsedKw)) {
            const cleaned = parsedKw.map((v) => String(v ?? "").trim()).filter(Boolean);
            if (cleaned.length > 0) {
              explicitKeywords = cleaned;
            }
          }
        } catch {
          explicitKeywords = DEFAULT_EXPLICIT_KEYWORDS;
        }
      }

      if (!proposalsEnabled && !isParty) {
        return { error: "proposals_disabled" };
      }

      if (participant.proposals_used >= maxProposals) {
        return { error: "proposal_limit" };
      }

      if (!isParty && participant.last_proposed_at) {
        const lastMs = Date.parse(participant.last_proposed_at);
        if (!Number.isNaN(lastMs)) {
          const elapsed = Math.floor((Date.now() - lastMs) / 1000);
          if (elapsed < 120) {
            return {
              error: "cooldown_active",
              remainingSeconds: 120 - elapsed,
            };
          }
        }
      }

      const title = String(trackInput.title ?? "").trim();
      if (!title) {
        return { error: "invalid_track" };
      }
      const artist = String(trackInput.artist ?? "").trim();
      const duration = Number(trackInput.durationSeconds ?? 210);

      if (
        explicitFilterEnabled &&
        (Boolean(trackInput.isExplicit) ||
          Boolean(findExplicitKeyword(`${title} ${artist}`, explicitKeywords)))
      ) {
        return { error: "explicit" };
      }

      if (Number.isFinite(duration) && duration > maxSongDuration) {
        return { error: "too_long" };
      }

      const thumbnail =
        typeof trackInput.thumbnailUrl === "string" ? trackInput.thumbnailUrl : null;
      const videoId =
        typeof trackInput.youtubeVideoId === "string" && trackInput.youtubeVideoId.trim()
          ? trackInput.youtubeVideoId.trim()
          : null;
      const storagePath =
        typeof trackInput.storagePath === "string" && trackInput.storagePath.trim()
          ? trackInput.storagePath.trim()
          : null;
      const spotifyUri =
        typeof trackInput.spotifyUri === "string" && trackInput.spotifyUri.trim()
          ? trackInput.spotifyUri.trim()
          : null;
      const sourceRaw = typeof trackInput.source === "string" ? trackInput.source : "";
      const source: "youtube" | "upload" | "spotify" =
        sourceRaw === "upload" || sourceRaw === "spotify"
          ? sourceRaw
          : storagePath
            ? "upload"
            : "youtube";
      const dedupeKey =
        typeof trackInput.dedupeKey === "string" && trackInput.dedupeKey.trim()
          ? trackInput.dedupeKey.trim()
          : source === "upload" && storagePath
            ? `file:${storagePath}`
            : source === "spotify" && spotifyUri
              ? `sp:${spotifyUri}`
              : `yt:${videoId ?? title}`;

      const guestName =
        typeof trackInput.guestName === "string" && trackInput.guestName.trim()
          ? trackInput.guestName.trim().slice(0, 40)
          : null;
      const dedication =
        typeof trackInput.dedication === "string" && trackInput.dedication.trim()
          ? trackInput.dedication.trim().slice(0, 120)
          : null;
      const isKaraoke = Boolean(trackInput.isKaraoke);

      let trackRow = db
        .prepare("SELECT id FROM tracks WHERE venue_id = ? AND dedupe_key = ? LIMIT 1")
        .get(participant.venue_id, dedupeKey) as { id: string } | undefined;

      if (trackRow) {
        const existingActive = db
          .prepare(
            `SELECT id FROM queue_items
             WHERE night_session_id = ? AND track_id = ? AND status IN ('queued', 'playing', 'proposed')
             LIMIT 1`,
          )
          .get(night.id, trackRow.id) as { id: string } | undefined;

        if (existingActive) {
          return { error: "duplicate_active", trackId: trackRow.id };
        }
      }

      const queueCountRow = db
        .prepare(
          `SELECT count(*) AS c FROM queue_items
           WHERE night_session_id = ? AND status IN ('queued', 'proposed')`,
        )
        .get(night.id) as { c: number };
      if (Number(queueCountRow?.c ?? 0) >= maxQueueSize) {
        return { error: "queue_full" };
      }

      const ts = nowIso();
      if (!trackRow) {
        const newTrackId = crypto.randomUUID();
        db.prepare(
          `INSERT INTO tracks (
            id, venue_id, source, title, artist, duration_seconds, thumbnail_url,
            youtube_video_id, storage_path, dedupe_key, created_by_kind, created_by_participant_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'client', ?, ?)`,
        ).run(
          newTrackId,
          participant.venue_id,
          source,
          title,
          artist,
          Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : 210,
          thumbnail,
          source === "youtube" ? videoId : null,
          source === "upload" ? storagePath : null,
          dedupeKey,
          participant.id,
          ts,
        );
        trackRow = { id: newTrackId };
      }

      const initialStatus = threshold <= 1 ? "queued" : "proposed";
      const queueItemId = crypto.randomUUID();

      db.prepare(
        `INSERT INTO queue_items (
          id, venue_id, night_session_id, track_id, status, vote_count,
          proposed_by_participant_id, guest_name, dedication, is_karaoke, created_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      ).run(
        queueItemId,
        participant.venue_id,
        night.id,
        trackRow.id,
        initialStatus,
        participant.id,
        guestName,
        dedication,
        isKaraoke ? 1 : 0,
        ts,
      );

      db.prepare(
        `INSERT INTO votes (
          id, venue_id, night_session_id, participant_id, queue_item_id, track_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (night_session_id, participant_id, track_id) DO UPDATE SET
          queue_item_id = excluded.queue_item_id,
          created_at = excluded.created_at`,
      ).run(
        crypto.randomUUID(),
        participant.venue_id,
        night.id,
        participant.id,
        queueItemId,
        trackRow.id,
        ts,
      );

      db.prepare(
        "UPDATE participants SET proposals_used = proposals_used + 1, last_proposed_at = ?, last_seen_at = ? WHERE id = ?",
      ).run(ts, ts, participant.id);

      return {
        itemId: queueItemId,
        trackId: trackRow.id,
        duplicate: false,
        voteCount: 1,
        status: initialStatus,
      };
    });
  },

  // 5. cast_vote
  cast_vote(db, params, context) {
    const queueItemId = strParam(params, "p_queue_item_id").trim();

    return runInTransaction(db, () => {
      const participant = findParticipantInOpenNight(db, params, context);
      if (!participant) {
        return { ok: false, error: "night_closed" };
      }

      if (participant.credits_balance < 1) {
        return { ok: false, error: "no_credits" };
      }

      const item = db
        .prepare(
          "SELECT id, track_id, status, vote_count, night_session_id FROM queue_items WHERE id = ? AND night_session_id = ? LIMIT 1",
        )
        .get(queueItemId, participant.night_session_id) as
        | {
            id: string;
            track_id: string;
            status: string;
            vote_count: number;
            night_session_id: string;
          }
        | undefined;

      if (!item || (item.status !== "queued" && item.status !== "proposed")) {
        return { ok: false, error: "item_closed" };
      }

      const dupVote = db
        .prepare(
          "SELECT 1 FROM votes WHERE night_session_id = ? AND participant_id = ? AND track_id = ? LIMIT 1",
        )
        .get(participant.night_session_id, participant.id, item.track_id);

      if (dupVote) {
        return { ok: false, error: "duplicate" };
      }

      const ts = nowIso();
      db.prepare(
        `INSERT INTO votes (
          id, venue_id, night_session_id, participant_id, queue_item_id, track_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        crypto.randomUUID(),
        participant.venue_id,
        participant.night_session_id,
        participant.id,
        item.id,
        item.track_id,
        ts,
      );

      const newBalance = participant.credits_balance - 1;
      db.prepare("UPDATE participants SET credits_balance = ?, last_seen_at = ? WHERE id = ?").run(
        newBalance,
        ts,
        participant.id,
      );

      const threshold = getEffectiveVoteThreshold(db, participant.venue_id);
      const baseVotes = sanitizeVoteCount(item.vote_count);
      const newVotes = baseVotes + 1;
      const promoted = item.status === "proposed" && newVotes >= threshold;

      if (promoted) {
        db.prepare("UPDATE queue_items SET vote_count = ?, status = 'queued' WHERE id = ?").run(
          newVotes,
          item.id,
        );
      } else {
        db.prepare("UPDATE queue_items SET vote_count = ? WHERE id = ?").run(newVotes, item.id);
      }

      db.prepare(
        `INSERT INTO credit_transactions (
          id, participant_id, delta, balance_after, reason, queue_item_id, created_at
        ) VALUES (?, ?, -1, ?, 'vote', ?, ?)`,
      ).run(crypto.randomUUID(), participant.id, newBalance, item.id, ts);

      return {
        ok: true,
        voteCount: newVotes,
        balance: newBalance,
        promoted,
      };
    });
  },

  // 6. cast_party_turbo_vote
  cast_party_turbo_vote(db, params, context) {
    const queueItemId = strParam(params, "p_queue_item_id").trim();

    return runInTransaction(db, () => {
      const item = db
        .prepare(
          `SELECT qi.id, qi.venue_id, qi.night_session_id, qi.status, qi.vote_count,
                  ns.status AS night_status
           FROM queue_items qi
           JOIN night_sessions ns ON ns.id = qi.night_session_id
           WHERE qi.id = ?
           LIMIT 1`,
        )
        .get(queueItemId) as
        | {
            id: string;
            venue_id: string;
            night_session_id: string;
            status: string;
            vote_count: number;
            night_status: string;
          }
        | undefined;

      if (!item) {
        return { ok: false, error: "item_not_found" };
      }

      if (item.night_status !== "open") {
        return { ok: false, error: "night_closed" };
      }

      if (item.status !== "proposed" && item.status !== "queued") {
        return { ok: false, error: "item_closed" };
      }

      const venue = db
        .prepare("SELECT * FROM venues WHERE id = ? LIMIT 1")
        .get(item.venue_id) as VenueRow | undefined;
      if (!venue) {
        return { ok: false, error: "venue_not_found" };
      }

      const partyConfig = resolveVenuePartyConfig(db, venue);
      if (partyConfig.venueType !== "party" || partyConfig.partyMode !== "hybrid_turbo") {
        return { ok: false, error: "turbo_not_enabled" };
      }

      const explicitPid = optionalStrParam(params, "p_participant_id");
      const actorKey = explicitPid ?? resolveParticipantKey(params, context);
      const cooldownSeconds = Math.max(1, partyConfig.turboCooldownSeconds);

      const lastTurbo = db
        .prepare(
          `SELECT created_at
           FROM staff_actions
           WHERE venue_id = ? AND night_session_id = ? AND action = 'turbo_vote' AND actor_id = ?
           ORDER BY created_at DESC
           LIMIT 1`,
        )
        .get(item.venue_id, item.night_session_id, actorKey) as
        | { created_at: string }
        | undefined;

      if (lastTurbo?.created_at) {
        const lastMs = Date.parse(lastTurbo.created_at);
        if (!Number.isNaN(lastMs)) {
          const elapsed = Math.floor((Date.now() - lastMs) / 1000);
          if (elapsed < cooldownSeconds) {
            return {
              ok: false,
              error: "turbo_cooldown_active",
              remainingSeconds: cooldownSeconds - elapsed,
            };
          }
        }
      }

      const threshold = resolveEffectiveQueueThreshold(partyConfig);
      const baseVotes = sanitizeVoteCount(item.vote_count);
      const newVotes = baseVotes + 3;
      const newStatus = item.status === "proposed" && newVotes >= threshold ? "queued" : item.status;

      db.prepare("UPDATE queue_items SET vote_count = ?, status = ? WHERE id = ?").run(
        newVotes,
        newStatus,
        item.id,
      );

      recordStaffAction(db, {
        venueId: item.venue_id,
        nightSessionId: item.night_session_id,
        actorKind: "system",
        actorId: actorKey,
        action: "turbo_vote",
        payload: { queueItemId: item.id, newVotes, newStatus },
      });

      return {
        itemId: item.id,
        voteCount: newVotes,
        status: newStatus,
        promotedToQueue: item.status === "proposed" && newStatus === "queued",
      };
    });
  },

  // 7. owner_generate_code
  owner_generate_code(db, params, context) {
    const credits = Number(params.p_credits);
    if (!Number.isInteger(credits) || credits < 1 || credits > 50) {
      throw new RpcSqlError("invalid_credits");
    }

    return runInTransaction(db, () => {
      const venue = resolveVenueForOwnerAction(db, params, context);
      if (!venue) {
        throw new RpcSqlError("venue_not_found");
      }

      const night = db
        .prepare(
          "SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
        )
        .get(venue.id) as { id: string } | undefined;
      if (!night) {
        throw new RpcSqlError("night_closed");
      }

      let codeId = "";
      let codeStr = "";
      const ts = nowIso();
      let inserted = false;

      for (let attempt = 0; attempt < 10; attempt += 1) {
        codeStr = generateCryptoCode();
        codeId = crypto.randomUUID();
        try {
          db.prepare(
            `INSERT INTO vote_codes (
              id, venue_id, night_session_id, code, credits, status,
              created_by_kind, created_by_owner_id, printed_count, created_at
            ) VALUES (?, ?, ?, ?, ?, 'active', 'owner', ?, 0, ?)`,
          ).run(codeId, venue.id, night.id, codeStr, credits, venue.owner_id, ts);
          inserted = true;
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (!msg.includes("UNIQUE constraint failed")) {
            throw err;
          }
        }
      }

      if (!inserted) {
        throw new RpcSqlError("code_generation_failed");
      }

      recordStaffAction(db, {
        venueId: venue.id,
        nightSessionId: night.id,
        actorKind: "owner",
        actorId: venue.owner_id,
        action: "generate_code",
        payload: { code: codeStr, credits },
      });

      return {
        id: codeId,
        code: codeStr,
        credits,
        status: "active",
        createdAt: ts,
        printedCount: 0,
        createdByKind: "owner",
        createdByName: "Dueño",
      };
    });
  },

  // 8. get_code_history
  get_code_history(db, params, context) {
    const venue = resolveVenueForOwnerAction(db, params, context);
    if (!venue) {
      throw new RpcSqlError("venue_not_found");
    }

    const rows = db
      .prepare(
        `SELECT vc.id, vc.code, vc.credits, vc.status, vc.created_at, vc.printed_count,
                vc.created_by_kind, sm.name AS staff_name
         FROM vote_codes vc
         LEFT JOIN staff_members sm ON sm.id = vc.created_by_staff_id
         WHERE vc.venue_id = ?
         ORDER BY vc.created_at DESC`,
      )
      .all(venue.id) as Array<{
      id: string;
      code: string;
      credits: number;
      status: string;
      created_at: string;
      printed_count: number;
      created_by_kind: string;
      staff_name: string | null;
    }>;

    return rows.map((vc) => ({
      id: vc.id,
      code: vc.code,
      credits: vc.credits,
      status: vc.status,
      createdAt: vc.created_at,
      printedCount: vc.printed_count,
      createdByKind: vc.created_by_kind,
      createdByName:
        vc.created_by_kind === "owner"
          ? "Dueño"
          : vc.created_by_kind === "staff"
            ? (vc.staff_name ?? "Staff")
            : "Sistema",
    }));
  },

  // 9. increment_code_prints
  increment_code_prints(db, params, context) {
    const codeId = strParam(params, "p_code_id").trim();

    return runInTransaction(db, () => {
      const row = db
        .prepare(
          `SELECT vc.id, vc.venue_id, vc.night_session_id, vc.code, v.owner_id
           FROM vote_codes vc
           JOIN venues v ON v.id = vc.venue_id
           WHERE vc.id = ?
           LIMIT 1`,
        )
        .get(codeId) as
        | {
            id: string;
            venue_id: string;
            night_session_id: string;
            code: string;
            owner_id: string;
          }
        | undefined;

      if (!row || (context?.ownerId && row.owner_id !== context.ownerId)) {
        throw new RpcSqlError("code_not_found");
      }

      db.prepare("UPDATE vote_codes SET printed_count = printed_count + 1 WHERE id = ?").run(
        codeId,
      );

      recordStaffAction(db, {
        venueId: row.venue_id,
        nightSessionId: row.night_session_id,
        actorKind: "owner",
        actorId: row.owner_id,
        action: "print_code",
        payload: { codeId, code: row.code },
      });

      return null;
    });
  },

  // 10. owner_create_staff
  owner_create_staff(db, params, context) {
    const venueId = strParam(params, "p_venue_id").trim();
    const rawName = strParam(params, "p_name");
    const pin = strParam(params, "p_pin");

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE id = ? LIMIT 1")
        .get(venueId) as VenueRow | undefined;
      if (!venue || (context?.ownerId && venue.owner_id !== context.ownerId)) {
        return { ok: false, error: "forbidden" };
      }

      if (!/^\d{6}$/.test(pin)) {
        return { ok: false, error: "invalid_pin" };
      }

      const cleanName = rawName.trim();
      if (cleanName.length < 2) {
        return { ok: false, error: "name_too_short" };
      }

      const staffId = crypto.randomUUID();
      const ts = nowIso();
      db.prepare(
        `INSERT INTO staff_members (id, venue_id, name, pin_hash, active, created_at)
         VALUES (?, ?, ?, ?, 1, ?)`,
      ).run(staffId, venue.id, cleanName, hashPin(pin), ts);

      recordStaffAction(db, {
        venueId: venue.id,
        actorKind: "owner",
        actorId: venue.owner_id,
        action: "create_staff",
        payload: { staff_id: staffId, name: cleanName },
      });

      return { ok: true, staffId };
    });
  },

  // 11. owner_list_staff
  owner_list_staff(db, params, context) {
    const venueId = strParam(params, "p_venue_id").trim();
    const venue = db
      .prepare("SELECT * FROM venues WHERE id = ? LIMIT 1")
      .get(venueId) as VenueRow | undefined;
    if (!venue || (context?.ownerId && venue.owner_id !== context.ownerId)) {
      return { ok: false, error: "forbidden" };
    }

    const rows = db
      .prepare(
        `SELECT id, venue_id, name, active, failed_attempts, locked_until, last_login_at, created_at
         FROM staff_members
         WHERE venue_id = ?
         ORDER BY created_at ASC`,
      )
      .all(venue.id) as Array<{
      id: string;
      venue_id: string;
      name: string;
      active: number;
      failed_attempts: number;
      locked_until: string | null;
      last_login_at: string | null;
      created_at: string;
    }>;

    return rows.map((sm) => ({
      id: sm.id,
      venue_id: sm.venue_id,
      name: sm.name,
      active: Boolean(sm.active),
      failed_attempts: sm.failed_attempts,
      locked_until: sm.locked_until,
      last_login_at: sm.last_login_at,
      created_at: sm.created_at,
    }));
  },

  // 12. owner_reset_staff_pin
  owner_reset_staff_pin(db, params, context) {
    const staffId = strParam(params, "p_staff_id").trim();
    const pin = strParam(params, "p_pin");

    return runInTransaction(db, () => {
      const staff = db
        .prepare(
          `SELECT sm.id, sm.venue_id, v.owner_id
           FROM staff_members sm
           JOIN venues v ON v.id = sm.venue_id
           WHERE sm.id = ?
           LIMIT 1`,
        )
        .get(staffId) as { id: string; venue_id: string; owner_id: string } | undefined;

      if (!staff || (context?.ownerId && staff.owner_id !== context.ownerId)) {
        return { ok: false, error: "forbidden" };
      }

      if (!/^\d{6}$/.test(pin)) {
        return { ok: false, error: "invalid_pin" };
      }

      db.prepare(
        "UPDATE staff_members SET pin_hash = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?",
      ).run(hashPin(pin), staff.id);

      recordStaffAction(db, {
        venueId: staff.venue_id,
        actorKind: "owner",
        actorId: staff.owner_id,
        action: "reset_staff_pin",
        payload: { staff_id: staff.id },
      });

      return { ok: true };
    });
  },

  // 13. owner_open_night
  owner_open_night(db, params, context) {
    return runInTransaction(db, () => {
      const venue = resolveVenueForOwnerAction(db, params, context);
      if (!venue) {
        throw new RpcSqlError("venue_not_found");
      }

      activeLicensePolicyHook.assertCanOpenNight?.(db, venue.id);

      const existing = db
        .prepare("SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' LIMIT 1")
        .get(venue.id) as { id: string } | undefined;
      if (existing) {
        throw new RpcSqlError("night_already_open");
      }

      const nightId = crypto.randomUUID();
      const ts = nowIso();
      db.prepare(
        `INSERT INTO night_sessions (
          id, venue_id, status, opened_by_kind, opened_by_id, opened_at,
          current_round_started_at, current_round_number
        ) VALUES (?, ?, 'open', 'owner', ?, ?, ?, 1)`,
      ).run(nightId, venue.id, venue.owner_id, ts, ts);

      db.prepare(
        `INSERT INTO venue_playback_state (venue_id, current_track, updated_at)
         VALUES (?, NULL, ?)
         ON CONFLICT (venue_id) DO UPDATE SET
           current_track = NULL,
           updated_at = excluded.updated_at`,
      ).run(venue.id, ts);

      recordStaffAction(db, {
        venueId: venue.id,
        nightSessionId: nightId,
        actorKind: "owner",
        actorId: venue.owner_id,
        action: "open_night",
        payload: { nightId },
      });

      return {
        nightId,
        status: "open",
      };
    });
  },

  // 14. owner_close_night
  owner_close_night(db, params, context) {
    return runInTransaction(db, () => {
      const venue = resolveVenueForOwnerAction(db, params, context);
      if (!venue) {
        throw new RpcSqlError("venue_not_found");
      }

      const night = db
        .prepare("SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' LIMIT 1")
        .get(venue.id) as { id: string } | undefined;
      if (!night) {
        throw new RpcSqlError("night_not_open");
      }

      const ts = nowIso();
      db.prepare("UPDATE night_sessions SET status = 'closed', closed_at = ? WHERE id = ?").run(
        ts,
        night.id,
      );

      db.prepare(
        "UPDATE vote_codes SET status = 'expired' WHERE night_session_id = ? AND status = 'active'",
      ).run(night.id);

      const positiveParticipants = db
        .prepare("SELECT id, credits_balance FROM participants WHERE night_session_id = ? AND credits_balance > 0")
        .all(night.id) as Array<{ id: string; credits_balance: number }>;

      const insertTx = db.prepare(
        `INSERT INTO credit_transactions (id, participant_id, delta, balance_after, reason, created_at)
         VALUES (?, ?, ?, 0, 'night_close', ?)`,
      );
      for (const p of positiveParticipants) {
        insertTx.run(crypto.randomUUID(), p.id, -p.credits_balance, ts);
      }

      db.prepare(
        "UPDATE participants SET credits_balance = 0 WHERE night_session_id = ? AND credits_balance > 0",
      ).run(night.id);

      db.prepare(
        "UPDATE venue_playback_state SET current_track = NULL, updated_at = ? WHERE venue_id = ?",
      ).run(ts, venue.id);

      recordStaffAction(db, {
        venueId: venue.id,
        nightSessionId: night.id,
        actorKind: "owner",
        actorId: venue.owner_id,
        action: "close_night",
        payload: { nightId: night.id },
      });

      return {
        nightId: night.id,
        status: "closed",
      };
    });
  },

  // 15. owner_night_summary
  owner_night_summary(db, params, context) {
    const venueId = strParam(params, "p_venue_id").trim();
    const venue = db
      .prepare("SELECT * FROM venues WHERE id = ? LIMIT 1")
      .get(venueId) as VenueRow | undefined;
    if (!venue || (context?.ownerId && venue.owner_id !== context.ownerId)) {
      return { ok: false, error: "forbidden" };
    }

    const night = db
      .prepare("SELECT id FROM night_sessions WHERE venue_id = ? ORDER BY opened_at DESC LIMIT 1")
      .get(venue.id) as { id: string } | undefined;

    if (!night) {
      return {
        votesCount: 0,
        creditsIssued: 0,
        creditsSpent: 0,
        codesGenerated: 0,
        codesRedeemed: 0,
        topTracks: [],
      };
    }

    const votesRow = db
      .prepare("SELECT count(*) AS c FROM votes WHERE night_session_id = ?")
      .get(night.id) as { c: number };
    const codesRow = db
      .prepare(
        "SELECT count(*) AS c, coalesce(sum(credits), 0) AS s FROM vote_codes WHERE night_session_id = ?",
      )
      .get(night.id) as { c: number; s: number };
    const redeemedRow = db
      .prepare(
        "SELECT count(*) AS c FROM vote_codes WHERE night_session_id = ? AND status = 'redeemed'",
      )
      .get(night.id) as { c: number };
    const spentRow = db
      .prepare(
        `SELECT coalesce(sum(abs(ct.delta)), 0) AS s
         FROM credit_transactions ct
         JOIN participants p ON p.id = ct.participant_id
         WHERE p.night_session_id = ? AND ct.delta < 0 AND ct.reason = 'vote'`,
      )
      .get(night.id) as { s: number };

    const topTracks = db
      .prepare(
        `SELECT t.title, t.artist,
                CASE WHEN qi.vote_count >= 9999 THEN 0 ELSE qi.vote_count END AS votes
         FROM queue_items qi
         JOIN tracks t ON t.id = qi.track_id
         WHERE qi.night_session_id = ?
         ORDER BY votes DESC, qi.vote_count DESC
         LIMIT 5`,
      )
      .all(night.id) as Array<{ title: string; artist: string; votes: number }>;

    return {
      votesCount: Number(votesRow?.c ?? 0),
      creditsIssued: Number(codesRow?.s ?? 0),
      creditsSpent: Number(spentRow?.s ?? 0),
      codesGenerated: Number(codesRow?.c ?? 0),
      codesRedeemed: Number(redeemedRow?.c ?? 0),
      topTracks,
    };
  },

  // 16. owner_queue_action
  owner_queue_action(db, params, context) {
    const itemId = strParam(params, "p_item_id").trim();
    const action = strParam(params, "p_action").trim();

    return runInTransaction(db, () => {
      if (action !== "skip" && action !== "veto") {
        return { ok: false, error: "invalid_action" };
      }

      const item = db
        .prepare(
          `SELECT qi.id, qi.track_id, qi.status, qi.night_session_id,
                  ns.status AS night_status, ns.venue_id, v.owner_id
           FROM queue_items qi
           JOIN night_sessions ns ON ns.id = qi.night_session_id
           JOIN venues v ON v.id = ns.venue_id
           WHERE qi.id = ?
           LIMIT 1`,
        )
        .get(itemId) as
        | {
            id: string;
            track_id: string;
            status: string;
            night_session_id: string;
            night_status: string;
            venue_id: string;
            owner_id: string;
          }
        | undefined;

      if (!item) {
        return { ok: false, error: "not_found" };
      }
      if (context?.ownerId && item.owner_id !== context.ownerId) {
        return { ok: false, error: "forbidden" };
      }
      if (item.night_status !== "open") {
        return { ok: false, error: "night_closed" };
      }

      const ts = nowIso();
      if (action === "skip") {
        if (item.status !== "playing" && item.status !== "queued") {
          return { ok: false, error: "invalid_status" };
        }
        db.prepare("UPDATE queue_items SET status = 'skipped', ended_at = ? WHERE id = ?").run(
          ts,
          item.id,
        );
        if (item.status === "playing") {
          db.prepare(
            "UPDATE venue_playback_state SET current_track = NULL, updated_at = ? WHERE venue_id = ?",
          ).run(ts, item.venue_id);
        } else {
          clearPlaybackCurrentTrackIfMatching(
            db,
            item.venue_id,
            item.night_session_id,
            item.id,
            item.track_id,
            ts,
          );
        }
      } else {
        if (item.status !== "queued" && item.status !== "proposed") {
          return { ok: false, error: "not_queued" };
        }
        db.prepare("UPDATE queue_items SET status = 'vetoed', ended_at = ? WHERE id = ?").run(
          ts,
          item.id,
        );
      }

      recordStaffAction(db, {
        venueId: item.venue_id,
        nightSessionId: item.night_session_id,
        actorKind: "owner",
        actorId: item.owner_id,
        action,
        payload: {
          item_id: item.id,
          track_id: item.track_id,
          prev_status: item.status,
        },
      });

      return { ok: true };
    });
  },

  // 17. owner_delete_track
  owner_delete_track(db, params, context) {
    const trackId = strParam(params, "p_track_id").trim();

    return runInTransaction(db, () => {
      const row = db
        .prepare(
          `SELECT t.id, t.venue_id, v.owner_id
           FROM tracks t
           JOIN venues v ON v.id = t.venue_id
           WHERE t.id = ?
           LIMIT 1`,
        )
        .get(trackId) as { id: string; venue_id: string; owner_id: string } | undefined;

      if (!row) {
        return { ok: false, error: "track_not_found" };
      }
      if (context?.ownerId && row.owner_id !== context.ownerId) {
        return { ok: false, error: "forbidden" };
      }

      db.prepare("DELETE FROM queue_items WHERE track_id = ?").run(trackId);
      db.prepare("DELETE FROM fallback_tracks WHERE track_id = ?").run(trackId);
      db.prepare("DELETE FROM playlist_tracks WHERE track_id = ?").run(trackId);
      db.prepare("DELETE FROM votes WHERE track_id = ?").run(trackId);
      db.prepare("DELETE FROM tracks WHERE id = ?").run(trackId);

      return { ok: true };
    });
  },

  // 18. resolve_voting_round
  resolve_voting_round(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const force = Boolean(params.p_force);
    return runInTransaction(db, () => resolveVotingRoundInternal(db, venueSlug, force));
  },

  // 19. get_playback_state
  get_playback_state(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
        .get(venueSlug) as VenueRow | undefined;
      if (!venue) {
        return { ok: false, error: "venue_not_found" };
      }

      db.prepare("INSERT OR IGNORE INTO venue_playback_state (venue_id) VALUES (?)").run(venue.id);
      const state = db
        .prepare("SELECT * FROM venue_playback_state WHERE venue_id = ? LIMIT 1")
        .get(venue.id) as PlaybackStateRow | undefined;
      if (!state) {
        return { ok: false, error: "playback_state_unavailable" };
      }

      return {
        ok: true,
        venueId: venue.id,
        isPaused: Boolean(state.is_paused),
        volume: state.volume,
        isMuted: Boolean(state.is_muted),
        karaokeMode: Boolean(state.karaoke_mode),
        currentTrack: parseJsonObject(state.current_track),
        lastCommand: state.last_command,
        commandSeq: state.command_seq,
      };
    });
  },

  // 20. send_playback_command
  send_playback_command(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const command = strParam(params, "p_command").trim();
    const payload =
      params.p_payload && typeof params.p_payload === "object"
        ? (params.p_payload as Record<string, unknown>)
        : {};

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
        .get(venueSlug) as VenueRow | undefined;
      if (!venue) {
        return { ok: false, error: "venue_not_found" };
      }

      db.prepare("INSERT OR IGNORE INTO venue_playback_state (venue_id) VALUES (?)").run(venue.id);
      const state = db
        .prepare("SELECT * FROM venue_playback_state WHERE venue_id = ? LIMIT 1")
        .get(venue.id) as PlaybackStateRow | undefined;
      if (!state) {
        return { ok: false, error: "playback_state_unavailable" };
      }

      let newPaused = Boolean(state.is_paused);
      let newVolume = state.volume;
      let newMuted = Boolean(state.is_muted);
      let newKaraoke = Boolean(state.karaoke_mode);
      let newCurrentTrack = parseJsonObject(state.current_track);
      const ts = nowIso();

      if (command === "pause") {
        newPaused = true;
      } else if (command === "resume") {
        newPaused = false;
      } else if (command === "toggle_pause") {
        newPaused = !newPaused;
      } else if (command === "set_volume") {
        const rawVol = Number(payload.volume ?? newVolume);
        newVolume = Math.max(0, Math.min(100, Number.isFinite(rawVol) ? Math.round(rawVol) : newVolume));
        newMuted = false;
      } else if (command === "mute") {
        newMuted = true;
      } else if (command === "unmute") {
        newMuted = false;
      } else if (command === "toggle_mute") {
        newMuted = !newMuted;
      } else if (command === "set_karaoke_mode") {
        newKaraoke = typeof payload.enabled === "boolean" ? payload.enabled : !newKaraoke;
      } else if (command === "play_now") {
        newPaused = false;
        const incoming =
          payload.track && typeof payload.track === "object"
            ? (payload.track as Record<string, unknown>)
            : null;
        if (incoming && typeof incoming.title === "string" && incoming.title.trim()) {
          const trackId = resolveOrCreatePlaybackTrack(db, venue.id, incoming);
          const itemId = `manual-${Math.floor(Date.now() / 1000)}`;
          newCurrentTrack = {
            itemId,
            trackId,
            title: String(incoming.title),
            artist: String(incoming.artist ?? "YouTube"),
            source: String(incoming.source ?? (incoming.storagePath ? "upload" : "youtube")),
            durationSeconds: Number(incoming.durationSeconds ?? 210),
            youtubeVideoId: incoming.youtubeVideoId ?? null,
            storagePath: incoming.storagePath ?? null,
            thumbnailUrl: incoming.thumbnailUrl ?? null,
            voteCount: 0,
            isKaraoke: Boolean(incoming.isKaraoke),
          };

          const night = db
            .prepare(
              "SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
            )
            .get(venue.id) as { id: string } | undefined;

          if (night) {
            db.prepare(
              "UPDATE queue_items SET status = 'skipped', ended_at = ? WHERE night_session_id = ? AND status = 'playing' AND track_id != ?",
            ).run(ts, night.id, trackId);

            const existingItem = db
              .prepare(
                "SELECT id, started_at, vote_count FROM queue_items WHERE night_session_id = ? AND track_id = ? AND status IN ('queued', 'playing', 'proposed') LIMIT 1",
              )
              .get(night.id, trackId) as
              | { id: string; started_at: string | null; vote_count: number }
              | undefined;

            if (existingItem) {
              db.prepare(
                "UPDATE queue_items SET status = 'playing', started_at = ?, ended_at = NULL, vote_count = ? WHERE id = ?",
              ).run(
                existingItem.started_at ?? ts,
                sanitizeVoteCount(existingItem.vote_count),
                existingItem.id,
              );
              newCurrentTrack.itemId = existingItem.id;
            } else {
              const newItemId = crypto.randomUUID();
              db.prepare(
                `INSERT INTO queue_items (
                  id, venue_id, night_session_id, track_id, proposed_by_participant_id,
                  status, vote_count, created_at, started_at
                ) VALUES (?, ?, ?, ?, NULL, 'playing', 0, ?, ?)`,
              ).run(newItemId, venue.id, night.id, trackId, ts, ts);
              newCurrentTrack.itemId = newItemId;
            }
          }
        }
      } else if (command === "enqueue_top") {
        const incoming =
          payload.track && typeof payload.track === "object"
            ? (payload.track as Record<string, unknown>)
            : null;
        if (incoming && typeof incoming.title === "string" && incoming.title.trim()) {
          const asPlaylistTrack = Boolean(payload.asPlaylistTrack);
          const targetVoteCount = asPlaylistTrack ? 0 : 99999;
          const trackId = resolveOrCreatePlaybackTrack(db, venue.id, incoming);
          const night = db
            .prepare(
              "SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
            )
            .get(venue.id) as { id: string } | undefined;

          if (night) {
            const existingItem = db
              .prepare(
                "SELECT id, status, vote_count FROM queue_items WHERE night_session_id = ? AND track_id = ? AND status IN ('queued', 'playing', 'proposed') LIMIT 1",
              )
              .get(night.id, trackId) as
              | { id: string; status: string; vote_count: number }
              | undefined;

            if (existingItem) {
              if (existingItem.status !== "playing") {
                const nextVoteCount = asPlaylistTrack
                  ? sanitizeVoteCount(existingItem.vote_count)
                  : targetVoteCount;
                db.prepare("UPDATE queue_items SET status = 'queued', vote_count = ? WHERE id = ?").run(
                  nextVoteCount,
                  existingItem.id,
                );
              }
            } else {
              db.prepare(
                `INSERT INTO queue_items (
                  id, venue_id, night_session_id, track_id, proposed_by_participant_id,
                  status, vote_count, created_at
                ) VALUES (?, ?, ?, ?, NULL, 'queued', ?, ?)`,
              ).run(crypto.randomUUID(), venue.id, night.id, trackId, targetVoteCount, ts);
            }
          }
        }
      } else if (command === "skip") {
        const night = db
          .prepare(
            "SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
          )
          .get(venue.id) as { id: string } | undefined;

        if (night) {
          db.prepare(
            "UPDATE queue_items SET status = 'skipped', ended_at = ? WHERE night_session_id = ? AND status = 'playing'",
          ).run(ts, night.id);

          const threshold = getEffectiveVoteThreshold(db, venue.id);
          const nextTrack = db
            .prepare(
              `SELECT qi.id, qi.vote_count, t.id AS track_id, t.title, t.artist,
                      t.source, t.duration_seconds, t.thumbnail_url, t.youtube_video_id, t.storage_path
               FROM queue_items qi
               JOIN tracks t ON t.id = qi.track_id
               WHERE qi.night_session_id = ?
                 AND qi.status = 'queued'
                 AND (qi.vote_count = 0 OR qi.vote_count >= ?)
               ORDER BY qi.vote_count DESC, qi.created_at ASC
               LIMIT 1`,
            )
            .get(night.id, threshold) as
            | {
                id: string;
                vote_count: number;
                track_id: string;
                title: string;
                artist: string;
                source: string;
                duration_seconds: number | null;
                thumbnail_url: string | null;
                youtube_video_id: string | null;
                storage_path: string | null;
              }
            | undefined;

          if (nextTrack) {
            db.prepare("UPDATE queue_items SET status = 'playing', started_at = ? WHERE id = ?").run(
              ts,
              nextTrack.id,
            );
            newCurrentTrack = {
              itemId: nextTrack.id,
              trackId: nextTrack.track_id,
              title: nextTrack.title,
              artist: nextTrack.artist,
              source: nextTrack.source || "youtube",
              durationSeconds: nextTrack.duration_seconds ?? 210,
              youtubeVideoId: nextTrack.youtube_video_id,
              storagePath: nextTrack.storage_path,
              thumbnailUrl: nextTrack.thumbnail_url,
              voteCount: sanitizeVoteCount(nextTrack.vote_count),
            };
          } else {
            newCurrentTrack = null;
          }
        } else {
          newCurrentTrack = null;
        }
      }

      const nextSeq = state.command_seq + 1;
      db.prepare(
        `UPDATE venue_playback_state
         SET is_paused = ?, volume = ?, is_muted = ?, karaoke_mode = ?,
             current_track = ?, last_command = ?, command_seq = ?, updated_at = ?
         WHERE venue_id = ?`,
      ).run(
        newPaused ? 1 : 0,
        newVolume,
        newMuted ? 1 : 0,
        newKaraoke ? 1 : 0,
        newCurrentTrack ? JSON.stringify(newCurrentTrack) : null,
        command,
        nextSeq,
        ts,
        venue.id,
      );

      return {
        ok: true,
        venueId: venue.id,
        command,
        isPaused: newPaused,
        volume: newVolume,
        isMuted: newMuted,
        karaokeMode: newKaraoke,
        currentTrack: newCurrentTrack,
        lastCommand: command,
        commandSeq: nextSeq,
      };
    });
  },

  // 21. player_state
  player_state(db, params) {
    const token = strParam(params, "p_token");
    if (!token) {
      return { ok: false, error: "unauthorized" };
    }
    const tokenHash = sha256Hex(token);

    return runInTransaction(db, () => {
      const device = db
        .prepare(
          `SELECT pd.*, v.name AS venue_name, v.slug AS venue_slug
           FROM player_devices pd
           JOIN venues v ON v.id = pd.venue_id
           WHERE pd.token_hash = ? AND pd.revoked_at IS NULL
           LIMIT 1`,
        )
        .get(tokenHash) as
        | {
            id: string;
            venue_id: string;
            last_seen_at: string | null;
            venue_name: string;
            venue_slug: string;
          }
        | undefined;

      if (!device) {
        return { ok: false, error: "unauthorized" };
      }

      const lastSeenMs = device.last_seen_at ? Date.parse(device.last_seen_at) : 0;
      if (!device.last_seen_at || Number.isNaN(lastSeenMs) || Date.now() - lastSeenMs > 60_000) {
        db.prepare("UPDATE player_devices SET last_seen_at = ? WHERE id = ?").run(
          nowIso(),
          device.id,
        );
      }

      const night = db
        .prepare(
          "SELECT * FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
        )
        .get(device.venue_id) as NightRow | undefined;

      let nowPlaying: Record<string, unknown> | null = null;
      let queue: Array<Record<string, unknown>> = [];

      if (night) {
        const playing = db
          .prepare(
            `SELECT qi.id AS itemId, t.id AS trackId, t.title, t.artist, t.source,
                    t.duration_seconds AS durationSeconds, t.youtube_video_id AS youtubeVideoId,
                    t.storage_path AS storagePath, t.thumbnail_url AS thumbnailUrl,
                    qi.vote_count AS voteCount, qi.started_at AS startedAt
             FROM queue_items qi
             JOIN tracks t ON t.id = qi.track_id
             WHERE qi.night_session_id = ? AND qi.status = 'playing'
             LIMIT 1`,
          )
          .get(night.id) as Record<string, unknown> | undefined;
        nowPlaying = playing
          ? { ...playing, voteCount: sanitizeVoteCount(Number(playing.voteCount ?? 0)) }
          : null;

        const rawQueue = db
          .prepare(
            `SELECT qi.id AS itemId, t.id AS trackId, t.title, t.artist, t.source,
                    t.duration_seconds AS durationSeconds, t.youtube_video_id AS youtubeVideoId,
                    t.storage_path AS storagePath, t.thumbnail_url AS thumbnailUrl,
                    qi.vote_count AS voteCount, qi.created_at AS createdAt
             FROM queue_items qi
             JOIN tracks t ON t.id = qi.track_id
             WHERE qi.night_session_id = ? AND qi.status = 'queued'
             ORDER BY qi.vote_count DESC, qi.created_at ASC
             LIMIT 10`,
          )
          .all(night.id) as Array<Record<string, unknown>>;
        queue = rawQueue.map((row) => ({
          ...row,
          voteCount: sanitizeVoteCount(Number(row.voteCount ?? 0)),
        }));
      }

      const fallback = db
        .prepare(
          `SELECT ('fallback-' || ft.id) AS itemId, t.id AS trackId, t.title, t.artist, t.source,
                  t.duration_seconds AS durationSeconds, t.youtube_video_id AS youtubeVideoId,
                  t.storage_path AS storagePath, t.thumbnail_url AS thumbnailUrl,
                  0 AS voteCount, ft.position AS position
           FROM fallback_tracks ft
           JOIN tracks t ON t.id = ft.track_id
           WHERE ft.venue_id = ?
           ORDER BY ft.position ASC`,
        )
        .all(device.venue_id) as Array<Record<string, unknown>>;

      return {
        ok: true,
        deviceId: device.id,
        venue: {
          id: device.venue_id,
          name: device.venue_name,
          slug: device.venue_slug,
        },
        nightId: night?.id ?? null,
        nightStatus: night ? "active" : "closed",
        nowPlaying,
        queue,
        fallback,
        serverTime: nowIso(),
      };
    });
  },

  // 22. player_event
  player_event(db, params) {
    const token = strParam(params, "p_token");
    const action = strParam(params, "p_action");
    const itemId = strParam(params, "p_item_id").trim();

    if (action !== "started" && action !== "finished" && action !== "failed") {
      return { ok: false, error: "invalid_action" };
    }
    if (!token) {
      return { ok: false, error: "unauthorized" };
    }
    const tokenHash = sha256Hex(token);

    return runInTransaction(db, () => {
      const device = db
        .prepare("SELECT * FROM player_devices WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1")
        .get(tokenHash) as { id: string; last_seen_at: string | null } | undefined;

      if (!device) {
        return { ok: false, error: "unauthorized" };
      }

      const ts = nowIso();
      const lastSeenMs = device.last_seen_at ? Date.parse(device.last_seen_at) : 0;
      if (!device.last_seen_at || Number.isNaN(lastSeenMs) || Date.now() - lastSeenMs > 30_000) {
        db.prepare("UPDATE player_devices SET last_seen_at = ? WHERE id = ?").run(ts, device.id);
      }

      const item = db
        .prepare("SELECT id, venue_id, night_session_id, track_id FROM queue_items WHERE id = ? LIMIT 1")
        .get(itemId) as
        | { id: string; venue_id: string; night_session_id: string; track_id: string }
        | undefined;
      if (!item) {
        return { ok: false, error: "not_found" };
      }

      if (action === "started") {
        db.prepare(
          "UPDATE queue_items SET status = 'played', ended_at = ? WHERE night_session_id = ? AND status = 'playing' AND id != ?",
        ).run(ts, item.night_session_id, item.id);
        db.prepare("UPDATE queue_items SET status = 'playing', started_at = ? WHERE id = ?").run(
          ts,
          item.id,
        );
      } else if (action === "finished") {
        db.prepare(
          "UPDATE queue_items SET status = 'played', ended_at = ? WHERE id = ? AND status = 'playing'",
        ).run(ts, item.id);
        clearPlaybackCurrentTrackIfMatching(
          db,
          item.venue_id,
          item.night_session_id,
          item.id,
          item.track_id,
          ts,
        );
      } else if (action === "failed") {
        db.prepare("UPDATE queue_items SET status = 'failed', ended_at = ? WHERE id = ?").run(
          ts,
          item.id,
        );
        clearPlaybackCurrentTrackIfMatching(
          db,
          item.venue_id,
          item.night_session_id,
          item.id,
          item.track_id,
          ts,
        );
      }

      return { ok: true };
    });
  },

  // 23. request_tv_pairing_code
  request_tv_pairing_code(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const rawName = strParam(params, "p_device_name");

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
        .get(venueSlug) as VenueRow | undefined;
      if (!venue) {
        return { ok: false, error: "venue_not_found" };
      }

      const cleanName = rawName.trim() || "TV Salón";
      const code = String(crypto.randomInt(100_000, 1_000_000));
      const rawToken = crypto.randomBytes(32).toString("hex");
      const ts = nowIso();
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

      db.prepare("DELETE FROM tv_pairing_codes WHERE venue_slug = ? AND paired = 0").run(
        venueSlug,
      );

      db.prepare(
        `INSERT INTO tv_pairing_codes (
          id, venue_slug, code, device_name, raw_token, paired, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(crypto.randomUUID(), venueSlug, code, cleanName, rawToken, ts, expiresAt);

      return {
        ok: true,
        code,
        deviceName: cleanName,
        expiresInSeconds: 1800,
      };
    });
  },

  // 24. check_tv_pairing_status
  check_tv_pairing_status(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const code = strParam(params, "p_code").trim();

    const pair = db
      .prepare(
        `SELECT * FROM tv_pairing_codes
         WHERE venue_slug = ? AND code = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(venueSlug, code) as
      | {
          paired: number;
          raw_token: string;
          paired_device_id: string | null;
          device_name: string;
        }
      | undefined;

    if (!pair) {
      return { ok: false, error: "not_found" };
    }

    if (pair.paired) {
      return {
        ok: true,
        paired: true,
        token: pair.raw_token,
        deviceId: pair.paired_device_id,
        name: pair.device_name,
      };
    }

    return { ok: true, paired: false };
  },

  // 25. confirm_tv_pairing_code
  confirm_tv_pairing_code(db, params, context) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const code = strParam(params, "p_code").trim();
    const deviceName = optionalStrParam(params, "p_device_name");

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
        .get(venueSlug) as VenueRow | undefined;
      if (!venue) {
        return { ok: false, error: "venue_not_found" };
      }

      activeLicensePolicyHook.assertCanPairPlayer?.(db, venue.id);

      const ts = nowIso();
      const pair = db
        .prepare(
          `SELECT * FROM tv_pairing_codes
           WHERE (venue_slug = ? OR venue_slug = '__unassigned__')
             AND code = ?
             AND paired = 0
             AND expires_at > ?
           ORDER BY CASE WHEN venue_slug = ? THEN 0 ELSE 1 END, created_at DESC
           LIMIT 1`,
        )
        .get(venueSlug, code, ts, venueSlug) as
        | { id: string; device_name: string; raw_token: string }
        | undefined;

      if (!pair) {
        return { ok: false, error: "Código inválido o vencido" };
      }

      const finalName = deviceName ?? (pair.device_name || "TV Salón");
      const tokenHash = sha256Hex(pair.raw_token);
      const deviceId = crypto.randomUUID();

      db.prepare(
        `INSERT INTO player_devices (
          id, venue_id, name, token_hash, paired_by_owner_id, last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(deviceId, venue.id, finalName, tokenHash, context?.ownerId ?? venue.owner_id, ts, ts);

      db.prepare(
        "UPDATE tv_pairing_codes SET paired = 1, venue_slug = ?, paired_device_id = ?, device_name = ? WHERE id = ?",
      ).run(venue.slug, deviceId, finalName, pair.id);

      return {
        ok: true,
        deviceId,
        name: finalName,
        token: pair.raw_token,
      };
    });
  },

  // 26. owner_pair_player
  owner_pair_player(db, params, context) {
    const venueId = strParam(params, "p_venue_id").trim();
    const cleanName = optionalStrParam(params, "p_name") ?? "PC del bar";

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE id = ? LIMIT 1")
        .get(venueId) as VenueRow | undefined;
      if (!venue || (context?.ownerId && venue.owner_id !== context.ownerId)) {
        return { ok: false, error: "forbidden" };
      }

      activeLicensePolicyHook.assertCanPairPlayer?.(db, venue.id);

      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = sha256Hex(rawToken);
      const deviceId = crypto.randomUUID();
      const ts = nowIso();

      db.prepare(
        `INSERT INTO player_devices (
          id, venue_id, name, token_hash, paired_by_owner_id, last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(deviceId, venue.id, cleanName, tokenHash, venue.owner_id, ts, ts);

      recordStaffAction(db, {
        venueId: venue.id,
        actorKind: "owner",
        actorId: venue.owner_id,
        action: "pair_player",
        payload: { device_id: deviceId, name: cleanName },
      });

      return {
        ok: true,
        deviceId,
        name: cleanName,
        token: rawToken,
      };
    });
  },

  // 27. list_venue_player_devices
  list_venue_player_devices(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const venue = db
      .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
      .get(venueSlug) as VenueRow | undefined;
    if (!venue) {
      return { ok: false, error: "venue_not_found" };
    }

    const rows = db
      .prepare(
        `SELECT id, name, created_at, last_seen_at, revoked_at, display_config
         FROM player_devices
         WHERE venue_id = ? AND revoked_at IS NULL
         ORDER BY created_at DESC`,
      )
      .all(venue.id) as Array<{
      id: string;
      name: string;
      created_at: string;
      last_seen_at: string | null;
      revoked_at: string | null;
      display_config: string | null;
    }>;

    const nowMs = Date.now();
    const devices = rows.map((pd) => {
      const lastSeenMs = pd.last_seen_at ? Date.parse(pd.last_seen_at) : 0;
      const isOnline =
        Boolean(pd.last_seen_at) && !Number.isNaN(lastSeenMs) && nowMs - lastSeenMs < 120_000;
      return {
        id: pd.id,
        name: pd.name,
        createdAt: pd.created_at,
        lastSeenAt: pd.last_seen_at,
        revokedAt: pd.revoked_at,
        isOnline,
        displayConfig: parseJsonObject(pd.display_config) ?? { ...DEFAULT_DISPLAY_CONFIG },
      };
    });

    return { ok: true, devices };
  },

  // 28. owner_revoke_player
  owner_revoke_player(db, params, context) {
    const deviceId = strParam(params, "p_device_id").trim();

    return runInTransaction(db, () => {
      const device = db
        .prepare(
          `SELECT pd.id, pd.venue_id, v.owner_id
           FROM player_devices pd
           JOIN venues v ON v.id = pd.venue_id
           WHERE pd.id = ?
           LIMIT 1`,
        )
        .get(deviceId) as { id: string; venue_id: string; owner_id: string } | undefined;

      if (!device || (context?.ownerId && device.owner_id !== context.ownerId)) {
        return { ok: false, error: "forbidden" };
      }

      db.prepare("UPDATE player_devices SET revoked_at = ? WHERE id = ?").run(nowIso(), device.id);

      recordStaffAction(db, {
        venueId: device.venue_id,
        actorKind: "owner",
        actorId: device.owner_id,
        action: "revoke_player",
        payload: { device_id: device.id },
      });

      return { ok: true };
    });
  },

  // 29. update_party_settings
  update_party_settings(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const patch =
      params.p_patch && typeof params.p_patch === "object"
        ? (params.p_patch as Record<string, unknown>)
        : {};

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
        .get(venueSlug) as VenueRow | undefined;
      if (!venue) {
        return { ok: false, error: "venue_not_found" };
      }

      db.prepare("INSERT OR IGNORE INTO venue_settings (venue_id) VALUES (?)").run(venue.id);
      const current = db
        .prepare("SELECT * FROM venue_settings WHERE venue_id = ? LIMIT 1")
        .get(venue.id) as VenueSettingsRow | undefined;
      if (!current) {
        return { ok: false, error: "settings_unavailable" };
      }

      const rawType = typeof patch.venueType === "string" ? patch.venueType : current.venue_type;
      const venueType: "bar" | "party" = rawType === "party" ? "party" : "bar";

      const rawMode = typeof patch.partyMode === "string" ? patch.partyMode : current.party_mode;
      const partyMode: "democratic" | "hybrid_turbo" | "party_games" =
        rawMode === "democratic" || rawMode === "hybrid_turbo" || rawMode === "party_games"
          ? rawMode
          : current.party_mode;

      const votesPerGuest = Math.max(
        0,
        Math.floor(Number(patch.votesPerGuest ?? current.party_votes_per_guest)),
      );
      const minVotesToQueue = Math.max(
        1,
        Math.floor(Number(patch.minVotesToQueue ?? current.party_min_votes_to_queue)),
      );
      const existingPartyPl = db
        .prepare("SELECT id, description FROM venue_playlists WHERE venue_id = ? AND name = '__party_config__' LIMIT 1")
        .get(venue.id) as { id: string; description: string | null } | undefined;
      const existingPlObj = parseJsonObject(existingPartyPl?.description) ?? {};

      const rawPropMode =
        typeof patch.proposalQueueMode === "string"
          ? patch.proposalQueueMode
          : typeof patch.minVotesToQueue === "number"
            ? existingPlObj.proposalQueueMode === "manual"
              ? "manual"
              : minVotesToQueue >= 2
                ? "votes"
                : venueType === "party"
                  ? "direct"
                  : "votes"
            : existingPlObj.proposalQueueMode;
      const proposalQueueMode: "direct" | "votes" | "manual" =
        rawPropMode === "direct" || rawPropMode === "votes" || rawPropMode === "manual"
          ? rawPropMode
          : venueType !== "party"
            ? (minVotesToQueue >= 2 || typeof patch.minVotesToQueue !== "number" ? "votes" : "direct")
            : minVotesToQueue <= 1
              ? "direct"
              : "votes";

      const resolvedMinVotesToQueue =
        proposalQueueMode === "direct"
          ? 1
          : proposalQueueMode === "votes" && minVotesToQueue < 2
            ? venueType === "bar"
              ? 5
              : 3
            : minVotesToQueue;

      const allowDedications =
        typeof patch.allowDedications === "boolean"
          ? patch.allowDedications
          : Boolean(current.allow_dedications);
      const allowGuestKaraoke =
        typeof patch.allowGuestKaraoke === "boolean"
          ? patch.allowGuestKaraoke
          : Boolean(current.allow_guest_karaoke);
      const turboCooldownSeconds = Math.max(
        30,
        Math.floor(Number(patch.turboCooldownSeconds ?? current.turbo_cooldown_seconds)),
      );
      const ts = nowIso();

      db.prepare(
        `UPDATE venue_settings
         SET venue_type = ?, party_mode = ?, party_votes_per_guest = ?,
             party_min_votes_to_queue = ?, allow_dedications = ?,
             allow_guest_karaoke = ?, turbo_cooldown_seconds = ?, updated_at = ?
         WHERE venue_id = ?`,
      ).run(
        venueType,
        partyMode,
        votesPerGuest,
        resolvedMinVotesToQueue,
        allowDedications ? 1 : 0,
        allowGuestKaraoke ? 1 : 0,
        turboCooldownSeconds,
        ts,
        venue.id,
      );

      const partyConfig: PartyConfig = {
        venueType,
        partyMode,
        votesPerGuest,
        minVotesToQueue: resolvedMinVotesToQueue,
        proposalQueueMode,
        allowDedications,
        allowGuestKaraoke,
        turboCooldownSeconds,
      };

      if (existingPartyPl) {
        const merged = {
          ...existingPlObj,
          ...partyConfig,
        };
        db.prepare("UPDATE venue_playlists SET description = ?, updated_at = ? WHERE id = ?").run(
          JSON.stringify(merged),
          ts,
          existingPartyPl.id,
        );
      } else {
        db.prepare(
          `INSERT INTO venue_playlists (id, venue_id, name, description, is_active, created_at, updated_at)
           VALUES (?, ?, '__party_config__', ?, 0, ?, ?)`,
        ).run(crypto.randomUUID(), venue.id, JSON.stringify(partyConfig), ts, ts);
      }

      const reconciledMode = resolveProposalQueueMode(partyConfig);
      if (reconciledMode === "direct") {
        db.prepare(
          `UPDATE queue_items
           SET status = 'queued'
           WHERE venue_id = ? AND status = 'proposed'`,
        ).run(venue.id);
      } else if (reconciledMode === "votes") {
        db.prepare(
          `UPDATE queue_items
           SET status = 'queued'
           WHERE venue_id = ? AND status = 'proposed' AND vote_count >= ?`,
        ).run(venue.id, resolveEffectiveQueueThreshold(partyConfig));
      }

      return {
        ok: true,
        partyConfig,
      };
    });
  },

  // 30. reset_party_guest_votes
  reset_party_guest_votes(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
        .get(venueSlug) as VenueRow | undefined;
      if (!venue) {
        return { ok: false, error: "venue_not_found" };
      }

      const partyConfig = resolveVenuePartyConfig(db, venue);

      const night = db
        .prepare(
          "SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
        )
        .get(venue.id) as { id: string } | undefined;

      const votesPerGuest = partyConfig.votesPerGuest;
      const newCredits = votesPerGuest > 0 ? votesPerGuest : 99999;

      if (night) {
        db.prepare("UPDATE participants SET credits_balance = ? WHERE night_session_id = ?").run(
          newCredits,
          night.id,
        );
      }

      return { ok: true, creditsResetTo: newCredits };
    });
  },
};

/**
 * Exact set of the 30 transactional RPC names defined by the specification.
 */
export const REGISTERED_SPEC_RPCS: ReadonlySet<string> = new Set(Object.keys(SPEC_RPC_HANDLERS));

/**
 * Additional RPCs invoked by existing src/lib/api/ callers (kept separate from REGISTERED_SPEC_RPCS
 * so the 30-RPC spec registry remains 1:1).
 */
const COMPAT_RPC_HANDLERS: Record<string, RpcHandler> = {
  owner_reorder_fallback(db, params, context) {
    const venueId = strParam(params, "p_venue_id").trim();
    const trackIds = Array.isArray(params.p_track_ids)
      ? params.p_track_ids.map((v) => String(v))
      : [];

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE id = ? LIMIT 1")
        .get(venueId) as VenueRow | undefined;
      if (!venue || (context?.ownerId && venue.owner_id !== context.ownerId)) {
        return { ok: false, error: "forbidden" };
      }

      for (const tid of trackIds) {
        const exists = db
          .prepare(
            "SELECT 1 FROM tracks WHERE id = ? AND venue_id = ? AND status = 'active' LIMIT 1",
          )
          .get(tid, venue.id);
        if (!exists) {
          return { ok: false, error: "invalid_tracks" };
        }
      }

      db.prepare("DELETE FROM fallback_tracks WHERE venue_id = ?").run(venue.id);

      const ins = db.prepare(
        "INSERT INTO fallback_tracks (id, venue_id, track_id, position) VALUES (?, ?, ?, ?)",
      );
      trackIds.forEach((tid, idx) => {
        ins.run(crypto.randomUUID(), venue.id, tid, idx);
      });

      recordStaffAction(db, {
        venueId: venue.id,
        actorKind: "owner",
        actorId: venue.owner_id,
        action: "reorder_fallback",
        payload: { track_count: trackIds.length },
      });

      return { ok: true };
    });
  },

  owner_toggle_staff_active(db, params, context) {
    const staffId = strParam(params, "p_staff_id").trim();
    const active = Boolean(params.p_active);

    return runInTransaction(db, () => {
      const staff = db
        .prepare(
          `SELECT sm.id, sm.venue_id, v.owner_id
           FROM staff_members sm
           JOIN venues v ON v.id = sm.venue_id
           WHERE sm.id = ?
           LIMIT 1`,
        )
        .get(staffId) as { id: string; venue_id: string; owner_id: string } | undefined;

      if (!staff || (context?.ownerId && staff.owner_id !== context.ownerId)) {
        return { ok: false, error: "forbidden" };
      }

      db.prepare("UPDATE staff_members SET active = ? WHERE id = ?").run(active ? 1 : 0, staff.id);

      recordStaffAction(db, {
        venueId: staff.venue_id,
        actorKind: "owner",
        actorId: staff.owner_id,
        action: "toggle_staff_active",
        payload: { staff_id: staff.id, active },
      });

      return { ok: true };
    });
  },

  update_tv_device_display(db, params) {
    const venueSlug = strParam(params, "p_venue_slug").trim();
    const deviceId = optionalStrParam(params, "p_device_id");
    const displayConfig =
      params.p_display_config && typeof params.p_display_config === "object"
        ? (params.p_display_config as Record<string, unknown>)
        : {};

    return runInTransaction(db, () => {
      const venue = db
        .prepare("SELECT * FROM venues WHERE slug = ? LIMIT 1")
        .get(venueSlug) as VenueRow | undefined;
      if (!venue) {
        return { ok: false, error: "venue_not_found" };
      }

      const targets = deviceId
        ? (db
            .prepare("SELECT id, display_config FROM player_devices WHERE venue_id = ? AND id = ?")
            .all(venue.id, deviceId) as Array<{ id: string; display_config: string | null }>)
        : (db
            .prepare(
              "SELECT id, display_config FROM player_devices WHERE venue_id = ? AND revoked_at IS NULL",
            )
            .all(venue.id) as Array<{ id: string; display_config: string | null }>);

      const upd = db.prepare("UPDATE player_devices SET display_config = ? WHERE id = ?");
      for (const dev of targets) {
        const merged = {
          ...(parseJsonObject(dev.display_config) ?? {}),
          ...displayConfig,
        };
        upd.run(JSON.stringify(merged), dev.id);
      }

      return {
        ok: true,
        deviceId,
        displayConfig,
      };
    });
  },
};

/**
 * Executes a registered local RPC against node:sqlite with atomic transaction guarantees.
 */
export function executeLocalRpc(
  db: DatabaseSync,
  fnName: string,
  params: Record<string, unknown> = {},
  context?: LocalRpcContext,
): LocalRpcResult {
  try {
    ensureDbSchemaReady(db);
    const handler = SPEC_RPC_HANDLERS[fnName] ?? COMPAT_RPC_HANDLERS[fnName];
    if (!handler) {
      return {
        data: null,
        error: {
          message: `Unknown local RPC: ${fnName}`,
          code: "UNKNOWN_RPC",
        },
      };
    }

    const data = handler(db, params ?? {}, context);
    return { data, error: null };
  } catch (err) {
    if (err instanceof RpcSqlError) {
      return {
        data: null,
        error: {
          message: err.message,
          code: err.code,
        },
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const explicitCode =
      err && typeof err === "object" && "code" in err && typeof err.code === "string"
        ? err.code
        : /^[A-Z0-9_]+$/.test(msg)
          ? msg
          : "RPC_ERROR";
    if (explicitCode === "CLOCK_ROLLBACK_DETECTED" && !db.isTransaction) {
      try {
        activeLicensePolicyHook.onClockRollbackDetected?.(db);
      } catch {
        // Best-effort persistence after transaction rollback
      }
    }
    return {
      data: null,
      error: {
        message: msg,
        code: explicitCode,
      },
    };
  }
}

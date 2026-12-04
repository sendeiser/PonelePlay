import type { DatabaseSync } from "node:sqlite";
import { runInTransaction } from "./connection";

interface LocalMigration {
  version: number;
  name: string;
  sql: string;
}

const SCHEMA_MIGRATIONS_DDL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
`;

const INITIAL_SCHEMA_V1_DDL = `
  CREATE TABLE IF NOT EXISTS venues (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    accent_color TEXT NOT NULL DEFAULT '#FFB703',
    logo_url TEXT,
    join_message TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS venues_owner_idx ON venues (owner_id);

  CREATE TABLE IF NOT EXISTS venue_settings (
    venue_id TEXT PRIMARY KEY REFERENCES venues(id) ON DELETE CASCADE,
    explicit_filter_enabled INTEGER NOT NULL DEFAULT 1,
    explicit_keywords TEXT NOT NULL DEFAULT '["puta","puto","mierda","sexo","porno","xxx","droga","nazi","fuck","shit","bitch","porn","sex","drugs"]',
    max_song_duration_seconds INTEGER NOT NULL DEFAULT 480,
    max_proposals_per_participant INTEGER NOT NULL DEFAULT 3,
    default_credits_per_code INTEGER NOT NULL DEFAULT 5,
    max_credits_per_code INTEGER NOT NULL DEFAULT 50,
    max_queue_size INTEGER NOT NULL DEFAULT 30,
    proposals_enabled INTEGER NOT NULL DEFAULT 1,
    voting_round_seconds INTEGER NOT NULL DEFAULT 180,
    voting_rounds_enabled INTEGER NOT NULL DEFAULT 1,
    voting_mode TEXT NOT NULL DEFAULT 'rounds',
    venue_type TEXT NOT NULL DEFAULT 'bar' CHECK (venue_type IN ('bar', 'party')),
    party_mode TEXT NOT NULL DEFAULT 'hybrid_turbo' CHECK (party_mode IN ('democratic', 'hybrid_turbo', 'party_games')),
    party_votes_per_guest INTEGER NOT NULL DEFAULT 0,
    party_min_votes_to_queue INTEGER NOT NULL DEFAULT 1,
    allow_dedications INTEGER NOT NULL DEFAULT 1,
    dedication_repeats INTEGER NOT NULL DEFAULT 2,
    dedication_style TEXT NOT NULL DEFAULT 'neon',
    allow_guest_karaoke INTEGER NOT NULL DEFAULT 1,
    turbo_cooldown_seconds INTEGER NOT NULL DEFAULT 180,
    audio_routing TEXT NOT NULL DEFAULT 'CABINA_ONLY',
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE IF NOT EXISTS venue_playlists (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    is_active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS venue_playlists_venue_idx ON venue_playlists (venue_id);

  CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('youtube', 'upload', 'spotify')),
    title TEXT NOT NULL,
    artist TEXT NOT NULL DEFAULT '',
    duration_seconds INTEGER,
    thumbnail_url TEXT,
    youtube_video_id TEXT,
    storage_path TEXT,
    spotify_uri TEXT,
    is_explicit INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    dedupe_key TEXT NOT NULL,
    created_by_kind TEXT NOT NULL DEFAULT 'owner' CHECK (created_by_kind IN ('owner', 'client')),
    created_by_participant_id TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (venue_id, dedupe_key)
  );
  CREATE INDEX IF NOT EXISTS tracks_venue_status_idx ON tracks (venue_id, status);
  CREATE INDEX IF NOT EXISTS tracks_youtube_idx ON tracks (venue_id, youtube_video_id);

  CREATE TABLE IF NOT EXISTS playlist_tracks (
    id TEXT PRIMARY KEY,
    playlist_id TEXT NOT NULL REFERENCES venue_playlists(id) ON DELETE CASCADE,
    track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (playlist_id, track_id)
  );
  CREATE INDEX IF NOT EXISTS playlist_tracks_pos_idx ON playlist_tracks (playlist_id, position);

  CREATE TABLE IF NOT EXISTS night_sessions (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    opened_by_kind TEXT NOT NULL DEFAULT 'owner' CHECK (opened_by_kind IN ('owner', 'staff', 'system')),
    opened_by_id TEXT,
    opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    closed_at TEXT,
    current_round_started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    current_round_number INTEGER NOT NULL DEFAULT 1
  );
  CREATE UNIQUE INDEX IF NOT EXISTS night_one_open_per_venue ON night_sessions (venue_id) WHERE status = 'open';
  CREATE INDEX IF NOT EXISTS night_venue_opened_idx ON night_sessions (venue_id, opened_at DESC);

  CREATE TABLE IF NOT EXISTS queue_items (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    night_session_id TEXT NOT NULL REFERENCES night_sessions(id) ON DELETE CASCADE,
    track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE RESTRICT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('proposed', 'queued', 'playing', 'played', 'skipped', 'vetoed', 'failed')),
    vote_count INTEGER NOT NULL DEFAULT 0 CHECK (vote_count >= 0),
    proposed_by_participant_id TEXT,
    guest_name TEXT,
    dedication TEXT,
    is_karaoke INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    started_at TEXT,
    ended_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS queue_no_duplicate_active ON queue_items (night_session_id, track_id) WHERE status IN ('queued', 'playing');
  CREATE UNIQUE INDEX IF NOT EXISTS queue_one_playing ON queue_items (night_session_id) WHERE status = 'playing';
  CREATE INDEX IF NOT EXISTS queue_order ON queue_items (night_session_id, status, vote_count DESC, created_at ASC);
  CREATE INDEX IF NOT EXISTS queue_track_idx ON queue_items (track_id);

  CREATE TABLE IF NOT EXISTS votes (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    night_session_id TEXT NOT NULL REFERENCES night_sessions(id) ON DELETE CASCADE,
    participant_id TEXT NOT NULL,
    queue_item_id TEXT NOT NULL REFERENCES queue_items(id) ON DELETE CASCADE,
    track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (night_session_id, participant_id, track_id)
  );
  CREATE INDEX IF NOT EXISTS votes_queue_item_idx ON votes (queue_item_id);

  CREATE TABLE IF NOT EXISTS fallback_tracks (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
    UNIQUE (venue_id, track_id)
  );
  CREATE INDEX IF NOT EXISTS fallback_position_idx ON fallback_tracks (venue_id, position);

  CREATE TABLE IF NOT EXISTS player_devices (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT 'PC del bar',
    token_hash TEXT NOT NULL UNIQUE,
    paired_by_owner_id TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    display_config TEXT DEFAULT '{"mode":"VIDEO","showQueue":true,"showProposals":true,"theme":"neon","scale":"normal"}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS player_devices_venue_idx ON player_devices (venue_id);

  CREATE TABLE IF NOT EXISTS tv_pairing_codes (
    id TEXT PRIMARY KEY,
    venue_slug TEXT NOT NULL,
    code TEXT NOT NULL,
    device_name TEXT NOT NULL DEFAULT 'TV Salón',
    raw_token TEXT NOT NULL,
    paired INTEGER NOT NULL DEFAULT 0,
    paired_device_id TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+30 minutes'))
  );
  CREATE INDEX IF NOT EXISTS tv_pairing_codes_slug_idx ON tv_pairing_codes (venue_slug, code);

  CREATE TABLE IF NOT EXISTS venue_playback_state (
    venue_id TEXT PRIMARY KEY REFERENCES venues(id) ON DELETE CASCADE,
    is_paused INTEGER NOT NULL DEFAULT 0,
    volume INTEGER NOT NULL DEFAULT 85 CHECK (volume BETWEEN 0 AND 100),
    is_muted INTEGER NOT NULL DEFAULT 0,
    karaoke_mode INTEGER NOT NULL DEFAULT 0,
    audio_routing TEXT NOT NULL DEFAULT 'CABINA_ONLY',
    current_track TEXT,
    last_command TEXT,
    command_seq INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE IF NOT EXISTS local_users (
    id TEXT PRIMARY KEY,
    venue_id TEXT REFERENCES venues(id) ON DELETE CASCADE,
    email TEXT UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'staff')),
    password_hash TEXT,
    pin_hash TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    last_login_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS local_users_venue_role_idx ON local_users (venue_id, role);
  CREATE INDEX IF NOT EXISTS local_users_email_idx ON local_users (email);

  CREATE TABLE IF NOT EXISTS local_yt_cache (
    cache_key TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS local_yt_cache_expires_idx ON local_yt_cache (expires_at);

  CREATE TABLE IF NOT EXISTS local_lyrics_cache (
    cache_key TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS local_lyrics_cache_expires_idx ON local_lyrics_cache (expires_at);

  CREATE TABLE IF NOT EXISTS local_license_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    plan TEXT NOT NULL,
    license_key TEXT,
    machine_id TEXT NOT NULL,
    max_tvs INTEGER NOT NULL DEFAULT 1,
    max_guests INTEGER NOT NULL DEFAULT 15,
    activated_at INTEGER NOT NULL,
    expires_at INTEGER,
    last_seen_at INTEGER NOT NULL,
    clock_rollback_detected INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
`;

const MIGRATIONS: readonly LocalMigration[] = [
  {
    version: 1,
    name: "001_initial_local_schema",
    sql: INITIAL_SCHEMA_V1_DDL,
  },
];

/**
 * Idempotently initializes and migrates all 17 local SQLite tables, indexes, and schema_migrations.
 */
export function ensureLocalSchema(db: DatabaseSync): void {
  runInTransaction(db, () => {
    db.exec(SCHEMA_MIGRATIONS_DDL);

    const checkStmt = db.prepare("SELECT version FROM schema_migrations WHERE version = ?");
    const insertStmt = db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)");

    let latestVersion = 0;
    for (const migration of MIGRATIONS) {
      const existing = checkStmt.get(migration.version) as { version: number } | undefined;
      if (!existing) {
        db.exec(migration.sql);
        insertStmt.run(migration.version, migration.name);
      }
      if (migration.version > latestVersion) {
        latestVersion = migration.version;
      }
    }

    db.exec(`PRAGMA user_version = ${latestVersion}`);
  });
}

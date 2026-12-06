package app.poneleplay.local.db

object LocalSchema {
    fun ensureSchema(driver: SqlDriver) {
        val statements = listOf(
            """
            CREATE TABLE IF NOT EXISTS venues (
              id TEXT PRIMARY KEY,
              owner_id TEXT NOT NULL,
              slug TEXT NOT NULL UNIQUE,
              name TEXT NOT NULL,
              venue_type TEXT NOT NULL DEFAULT 'bar',
              party_config TEXT,
              created_at TEXT NOT NULL
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS tracks (
              id TEXT PRIMARY KEY,
              venue_id TEXT NOT NULL,
              source TEXT NOT NULL DEFAULT 'youtube',
              title TEXT NOT NULL,
              artist TEXT NOT NULL,
              duration_seconds INTEGER NOT NULL DEFAULT 210,
              thumbnail_url TEXT,
              youtube_video_id TEXT,
              storage_path TEXT,
              dedupe_key TEXT NOT NULL,
              created_at TEXT NOT NULL,
              UNIQUE(venue_id, dedupe_key)
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS night_sessions (
              id TEXT PRIMARY KEY,
              venue_id TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'open',
              opened_at TEXT NOT NULL,
              closed_at TEXT
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS queue_items (
              id TEXT PRIMARY KEY,
              venue_id TEXT NOT NULL,
              night_session_id TEXT NOT NULL,
              track_id TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'queued',
              vote_count INTEGER NOT NULL DEFAULT 0,
              boost_score INTEGER NOT NULL DEFAULT 0,
              proposed_by_participant_id TEXT,
              guest_name TEXT,
              dedication TEXT,
              is_karaoke INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL,
              started_at TEXT,
              ended_at TEXT
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS votes (
              id TEXT PRIMARY KEY,
              queue_item_id TEXT NOT NULL,
              participant_id TEXT NOT NULL,
              created_at TEXT NOT NULL,
              UNIQUE(queue_item_id, participant_id)
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS player_devices (
              id TEXT PRIMARY KEY,
              venue_id TEXT NOT NULL,
              name TEXT NOT NULL,
              token_hash TEXT NOT NULL,
              raw_token TEXT NOT NULL,
              display_config TEXT,
              paired_by_owner_id TEXT,
              created_at TEXT NOT NULL,
              last_seen_at TEXT,
              revoked_at TEXT
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS tv_pairing_codes (
              id TEXT PRIMARY KEY,
              venue_slug TEXT NOT NULL,
              code TEXT NOT NULL,
              device_name TEXT NOT NULL DEFAULT 'Android TV Salón',
              raw_token TEXT NOT NULL,
              paired INTEGER NOT NULL DEFAULT 0,
              device_id TEXT,
              created_at TEXT NOT NULL,
              expires_at TEXT NOT NULL
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS venue_playback_state (
              venue_id TEXT PRIMARY KEY,
              is_paused INTEGER NOT NULL DEFAULT 0,
              volume INTEGER NOT NULL DEFAULT 85,
              is_muted INTEGER NOT NULL DEFAULT 0,
              tv_muted INTEGER NOT NULL DEFAULT 0,
              cabina_muted INTEGER NOT NULL DEFAULT 1,
              karaoke_mode INTEGER NOT NULL DEFAULT 0,
              current_track TEXT,
              last_command TEXT,
              command_seq INTEGER NOT NULL DEFAULT 0,
              seek_seq INTEGER NOT NULL DEFAULT 0,
              display_config TEXT,
              updated_at TEXT NOT NULL
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS local_users (
              id TEXT PRIMARY KEY,
              venue_id TEXT NOT NULL,
              role TEXT NOT NULL,
              email TEXT,
              display_name TEXT NOT NULL,
              password_hash TEXT,
              pin_hash TEXT,
              created_at TEXT NOT NULL
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS participants (
              id TEXT PRIMARY KEY,
              venue_id TEXT NOT NULL,
              night_session_id TEXT NOT NULL,
              display_name TEXT NOT NULL,
              credits INTEGER NOT NULL DEFAULT 3,
              token TEXT NOT NULL UNIQUE,
              created_at TEXT NOT NULL
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS vote_codes (
              id TEXT PRIMARY KEY,
              venue_id TEXT NOT NULL,
              code TEXT NOT NULL UNIQUE,
              credits INTEGER NOT NULL DEFAULT 5,
              max_uses INTEGER NOT NULL DEFAULT 1,
              uses_count INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL,
              expires_at TEXT
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS local_license_state (
              id INTEGER PRIMARY KEY CHECK (id = 1),
              machine_id TEXT NOT NULL,
              trial_started_at_ms INTEGER NOT NULL,
              last_seen_at_ms INTEGER NOT NULL,
              license_key TEXT,
              clock_rollback_detected INTEGER NOT NULL DEFAULT 0,
              updated_at TEXT NOT NULL
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS local_yt_cache (
              cache_key TEXT PRIMARY KEY,
              payload TEXT NOT NULL,
              expires_at_ms INTEGER NOT NULL
            )
            """.trimIndent(),
            """
            CREATE TABLE IF NOT EXISTS local_app_kv (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL,
              updated_at TEXT NOT NULL
            )
            """.trimIndent(),
            "CREATE INDEX IF NOT EXISTS idx_queue_night_status ON queue_items (night_session_id, status)",
            "CREATE INDEX IF NOT EXISTS idx_participants_night ON participants (night_session_id)",
            "CREATE INDEX IF NOT EXISTS idx_tv_pairing_code ON tv_pairing_codes (code, paired)"
        )
        for (sql in statements) {
            driver.exec(sql)
        }
    }
}

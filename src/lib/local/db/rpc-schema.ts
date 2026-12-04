import type { DatabaseSync } from "node:sqlite";
import { runInTransaction } from "./connection";
import { ensureLocalSchema } from "./schema";

const RPC_SCHEMA_VERSION = 2;
const RPC_SCHEMA_NAME = "002_rpc_auxiliary_schema";

const RPC_SCHEMA_V2_DDL = `
  CREATE TABLE IF NOT EXISTS participants (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    night_session_id TEXT NOT NULL REFERENCES night_sessions(id) ON DELETE CASCADE,
    auth_user_id TEXT NOT NULL,
    credits_balance INTEGER NOT NULL DEFAULT 0 CHECK (credits_balance >= 0),
    proposals_used INTEGER NOT NULL DEFAULT 0 CHECK (proposals_used >= 0),
    last_proposed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (night_session_id, auth_user_id)
  );
  CREATE INDEX IF NOT EXISTS participants_auth_idx ON participants (auth_user_id);
  CREATE INDEX IF NOT EXISTS participants_night_idx ON participants (night_session_id);

  CREATE TABLE IF NOT EXISTS staff_members (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_login_at TEXT
  );
  CREATE INDEX IF NOT EXISTS staff_active_by_venue ON staff_members (venue_id) WHERE active = 1;

  CREATE TABLE IF NOT EXISTS vote_codes (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    night_session_id TEXT NOT NULL REFERENCES night_sessions(id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE,
    credits INTEGER NOT NULL CHECK (credits BETWEEN 1 AND 50),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'redeemed', 'expired')),
    created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('owner', 'staff', 'system')),
    created_by_owner_id TEXT,
    created_by_staff_id TEXT REFERENCES staff_members(id) ON DELETE RESTRICT,
    redeemed_by_participant_id TEXT REFERENCES participants(id) ON DELETE SET NULL,
    printed_count INTEGER NOT NULL DEFAULT 0 CHECK (printed_count >= 0),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    redeemed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS codes_night_status_idx ON vote_codes (night_session_id, status);

  CREATE TABLE IF NOT EXISTS credit_transactions (
    id TEXT PRIMARY KEY,
    participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    delta INTEGER NOT NULL CHECK (delta <> 0),
    balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
    reason TEXT NOT NULL CHECK (reason IN ('code_redeem', 'vote', 'night_close')),
    vote_code_id TEXT REFERENCES vote_codes(id) ON DELETE SET NULL,
    queue_item_id TEXT REFERENCES queue_items(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS credit_tx_participant_idx ON credit_transactions (participant_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS staff_actions (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    night_session_id TEXT REFERENCES night_sessions(id) ON DELETE SET NULL,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner', 'staff', 'system')),
    actor_id TEXT,
    action TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS staff_actions_venue_idx ON staff_actions (venue_id, created_at DESC);

  CREATE UNIQUE INDEX IF NOT EXISTS venue_playlists_venue_name_uidx
    ON venue_playlists (venue_id, name);

  CREATE TRIGGER IF NOT EXISTS venues_create_settings
    AFTER INSERT ON venues
    FOR EACH ROW
    BEGIN
      INSERT OR IGNORE INTO venue_settings (venue_id) VALUES (NEW.id);
    END;
`;

const initializedDbs = new WeakSet<DatabaseSync>();

/**
 * Idempotently initializes the 5 auxiliary RPC tables, indexes, and triggers
 * (recording migration 2 in schema_migrations) without modifying ensureLocalSchema()'s
 * 17-table contract.
 */
export function ensureRpcSchema(db: DatabaseSync): void {
  ensureLocalSchema(db);

  runInTransaction(db, () => {
    const existing = db
      .prepare("SELECT version FROM schema_migrations WHERE version = ?")
      .get(RPC_SCHEMA_VERSION) as { version: number } | undefined;

    if (!existing) {
      db.exec(RPC_SCHEMA_V2_DDL);
      db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(
        RPC_SCHEMA_VERSION,
        RPC_SCHEMA_NAME,
      );
      db.exec(`PRAGMA user_version = ${RPC_SCHEMA_VERSION}`);
    }
  });

  initializedDbs.add(db);
}

/**
 * Fast per-connection guard ensuring both core (v1) and RPC auxiliary (v2)
 * schemas are present on the DatabaseSync handle.
 */
export function ensureDbSchemaReady(db: DatabaseSync): void {
  if (initializedDbs.has(db)) {
    return;
  }
  ensureRpcSchema(db);
}

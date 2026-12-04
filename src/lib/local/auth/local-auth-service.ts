import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getLocalDb, runInTransaction } from "../db/connection";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import { hashPassword, verifyPassword } from "./password";
import {
  createSessionPayload,
  signSessionToken,
  type LocalSessionPayload,
} from "./session";

export class LocalAuthError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status = 400) {
    super(message);
    this.name = "LocalAuthError";
    this.code = code;
    this.status = status;
  }
}

export interface LocalAuthUser {
  id: string;
  email: string | null;
  name: string;
  role: "owner" | "staff";
  venueId: string;
  venueSlug: string;
}

export type LocalLoginResult =
  | {
      ok: true;
      user: LocalAuthUser;
      token: string;
      payload: LocalSessionPayload;
    }
  | {
      ok: false;
      error: string;
      code: string;
    };

const MAX_FAILED_ATTEMPTS = 5;
const MAX_VENUE_PIN_ATTEMPTS = 10;
const LOCK_DURATION_MS = 5 * 60 * 1000;
const DUMMY_PASSWORD_HASH =
  "scrypt:00000000000000000000000000000000:0000000000000000000000000000000000000000000000000000000000000000";

interface PinThrottleBucket {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

const pinThrottleStore = new WeakMap<DatabaseSync, Map<string, PinThrottleBucket>>();

function getPinThrottleMap(db: DatabaseSync): Map<string, PinThrottleBucket> {
  let map = pinThrottleStore.get(db);
  if (!map) {
    map = new Map<string, PinThrottleBucket>();
    pinThrottleStore.set(db, map);
  }
  return map;
}

function isBucketLocked(map: Map<string, PinThrottleBucket>, key: string, nowMs: number): boolean {
  const bucket = map.get(key);
  if (!bucket) return false;
  if (bucket.lockedUntil > nowMs) {
    return true;
  }
  if (nowMs - bucket.windowStart > LOCK_DURATION_MS) {
    map.delete(key);
  }
  return false;
}

function recordBucketFailure(
  map: Map<string, PinThrottleBucket>,
  key: string,
  limit: number,
  nowMs: number,
): void {
  const existing = map.get(key);
  if (!existing || nowMs - existing.windowStart > LOCK_DURATION_MS) {
    const failures = 1;
    map.set(key, {
      failures,
      windowStart: nowMs,
      lockedUntil: failures >= limit ? nowMs + LOCK_DURATION_MS : 0,
    });
    return;
  }
  const failures = existing.failures + 1;
  existing.failures = failures;
  if (failures >= limit) {
    existing.lockedUntil = nowMs + LOCK_DURATION_MS;
  }
}

function resolveDb(explicitDb?: DatabaseSync): DatabaseSync {
  const db = explicitDb ?? getLocalDb();
  ensureDbSchemaReady(db);
  return db;
}

function slugifyVenueName(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base.length >= 3 ? base : "mi-local";
}

function isLocked(lockedUntil: string | null | undefined): boolean {
  if (!lockedUntil) return false;
  const ts = Date.parse(lockedUntil);
  return !Number.isNaN(ts) && ts > Date.now();
}

function recordFailedLoginAttempt(
  db: DatabaseSync,
  table: "local_users" | "staff_members",
  id: string,
  currentFailures: number,
): void {
  const nextFailures = currentFailures + 1;
  const lockedUntil =
    nextFailures >= MAX_FAILED_ATTEMPTS
      ? new Date(Date.now() + LOCK_DURATION_MS).toISOString()
      : null;
  db.prepare(`UPDATE "${table}" SET failed_attempts = ?, locked_until = ? WHERE id = ?`).run(
    nextFailures,
    lockedUntil,
    id,
  );
}

/**
 * Returns true if the single local installation owner/venue setup has already been completed.
 */
export function isInitialSetupCompleted(explicitDb?: DatabaseSync): boolean {
  const db = resolveDb(explicitDb);
  const ownerRow = db
    .prepare("SELECT id FROM local_users WHERE role = 'owner' LIMIT 1")
    .get() as { id: string } | undefined;
  if (ownerRow) return true;

  const venueRow = db.prepare("SELECT id FROM venues LIMIT 1").get() as { id: string } | undefined;
  return Boolean(venueRow);
}

/**
 * Returns minimal non-secret info about the primary local venue, or null if not yet initialized.
 */
export function getPrimaryLocalVenueInfo(
  explicitDb?: DatabaseSync,
): { id: string; name: string; slug: string } | null {
  const db = resolveDb(explicitDb);
  const row = db
    .prepare("SELECT id, name, slug FROM venues ORDER BY created_at ASC LIMIT 1")
    .get() as { id: string; name: string; slug: string } | undefined;
  return row ?? null;
}

/**
 * Performs the single initial owner + venue + settings + default playlist setup in SQLite.
 */
export async function setupInitialOwnerAndVenue(
  input: {
    venueName: string;
    email: string;
    password: string;
    slug?: string;
    venueType?: "bar" | "party";
  },
  explicitDb?: DatabaseSync,
): Promise<{ userId: string; venueId: string; slug: string; email: string; role: "owner" }> {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const password = typeof input.password === "string" ? input.password.trim() : "";
  const venueName = typeof input.venueName === "string" ? input.venueName.trim() : "";
  const slug = input.slug ? slugifyVenueName(input.slug) : slugifyVenueName(venueName);
  const venueType = input.venueType === "party" ? "party" : "bar";
  const isParty = venueType === "party";

  if (!email || !email.includes("@")) {
    throw new LocalAuthError("Ingresá un correo electrónico válido.", "INVALID_EMAIL", 400);
  }
  if (!password || password.length < 6) {
    throw new LocalAuthError(
      "La contraseña debe tener al menos 6 caracteres.",
      "WEAK_PASSWORD",
      400,
    );
  }
  if (!venueName) {
    throw new LocalAuthError(
      "El nombre del bar o salón es obligatorio.",
      "INVALID_VENUE_NAME",
      400,
    );
  }

  const db = resolveDb(explicitDb);
  const passwordHash = hashPassword(password);
  const userId = crypto.randomUUID();
  const venueId = crypto.randomUUID();
  const playlistId = crypto.randomUUID();
  const now = new Date().toISOString();

  runInTransaction(db, () => {
    const existingOwner = db
      .prepare("SELECT id FROM local_users WHERE role = 'owner' LIMIT 1")
      .get();
    const existingVenue = db.prepare("SELECT id FROM venues LIMIT 1").get();
    if (existingOwner || existingVenue) {
      throw new LocalAuthError(
        "El setup inicial ya fue completado.",
        "SETUP_ALREADY_COMPLETED",
        409,
      );
    }

    const accentColor = isParty ? "#EC4899" : "#6366F1";
    const joinMessage = isParty
      ? "¡Bienvenido a la fiesta! Escaneá el QR para pedir canciones, votar y mandar dedicatorias 🎉"
      : "¡Bienvenido! Escaneá el QR para pedir y votar canciones.";

    db.prepare(
      `INSERT INTO venues (id, owner_id, name, slug, accent_color, join_message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(venueId, userId, venueName, slug, accentColor, joinMessage, now);

    db.prepare(
      `INSERT INTO venue_settings (
         venue_id, explicit_filter_enabled, max_proposals_per_participant, max_queue_size,
         default_credits_per_code, max_credits_per_code, voting_mode, venue_type, party_mode,
         party_votes_per_guest, party_min_votes_to_queue, allow_dedications, allow_guest_karaoke,
         updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'rounds', ?, 'hybrid_turbo', 0, 1, 1, 1, ?)
       ON CONFLICT(venue_id) DO UPDATE SET
         explicit_filter_enabled = excluded.explicit_filter_enabled,
         max_proposals_per_participant = excluded.max_proposals_per_participant,
         max_queue_size = excluded.max_queue_size,
         default_credits_per_code = excluded.default_credits_per_code,
         max_credits_per_code = excluded.max_credits_per_code,
         voting_mode = excluded.voting_mode,
         venue_type = excluded.venue_type,
         updated_at = excluded.updated_at`,
    ).run(
      venueId,
      isParty ? 0 : 1,
      isParty ? 999 : 3,
      isParty ? 100 : 30,
      isParty ? 999 : 5,
      isParty ? 999 : 50,
      venueType,
      now,
    );

    db.prepare(
      `INSERT INTO local_users (
         id, venue_id, email, name, role, password_hash, active, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'owner', ?, 1, ?, ?)`,
    ).run(userId, venueId, email, venueName, passwordHash, now, now);

    db.prepare(
      `INSERT INTO venue_playlists (id, venue_id, name, description, is_active, created_at, updated_at)
       VALUES (?, ?, 'Principal', 'Playlist inicial del local', 1, ?, ?)`,
    ).run(playlistId, venueId, now, now);

    if (isParty) {
      db.prepare(
        `INSERT INTO venue_playlists (id, venue_id, name, description, is_active, created_at, updated_at)
         VALUES (?, ?, '__party_config__', ?, 0, ?, ?)`,
      ).run(
        crypto.randomUUID(),
        venueId,
        JSON.stringify({
          venueType: "party",
          partyMode: "hybrid_turbo",
          votesPerGuest: 0,
          minVotesToQueue: 1,
          allowDedications: true,
          allowGuestKaraoke: true,
          turboCooldownSeconds: 180,
        }),
        now,
        now,
      );
    }

    db.prepare("INSERT OR IGNORE INTO venue_playback_state (venue_id) VALUES (?)").run(venueId);
  });

  return { userId, venueId, slug, email, role: "owner" };
}

/**
 * Authenticates a local owner/operator using email and password (`scrypt` + `timingSafeEqual`).
 */
export async function loginWithEmailPassword(
  email: string,
  password: string,
  explicitDb?: DatabaseSync,
): Promise<LocalLoginResult> {
  const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  const cleanPassword = typeof password === "string" ? password.trim() : "";

  if (!cleanEmail || !cleanPassword) {
    return {
      ok: false,
      error: "Invalid login credentials",
      code: "INVALID_CREDENTIALS",
    };
  }

  const db = resolveDb(explicitDb);
  const userRow = db
    .prepare(
      `SELECT lu.id, lu.venue_id, lu.email, lu.name, lu.role, lu.password_hash,
              lu.active, lu.failed_attempts, lu.locked_until, v.slug AS venue_slug
       FROM local_users lu
       LEFT JOIN venues v ON v.id = lu.venue_id
       WHERE LOWER(lu.email) = ?
       LIMIT 1`,
    )
    .get(cleanEmail) as
    | {
        id: string;
        venue_id: string | null;
        email: string | null;
        name: string;
        role: "owner" | "staff";
        password_hash: string | null;
        active: number;
        failed_attempts: number;
        locked_until: string | null;
        venue_slug: string | null;
      }
    | undefined;

  if (!userRow || !userRow.active || !userRow.password_hash) {
    // Perform dummy scrypt check to equalize timing when user does not exist
    verifyPassword(cleanPassword, DUMMY_PASSWORD_HASH);
    return {
      ok: false,
      error: "Invalid login credentials",
      code: "INVALID_CREDENTIALS",
    };
  }

  if (isLocked(userRow.locked_until)) {
    return {
      ok: false,
      error: "Demasiados intentos fallidos. Esperá unos minutos e intentá nuevamente.",
      code: "RATE_LIMITED",
    };
  }

  const valid = verifyPassword(cleanPassword, userRow.password_hash);
  if (!valid) {
    recordFailedLoginAttempt(db, "local_users", userRow.id, userRow.failed_attempts);
    return {
      ok: false,
      error: "Invalid login credentials",
      code: "INVALID_CREDENTIALS",
    };
  }

  const now = new Date().toISOString();
  db.prepare(
    "UPDATE local_users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?",
  ).run(now, now, userRow.id);

  const venueId = userRow.venue_id ?? "";
  const venueSlug = userRow.venue_slug ?? "";
  const payload = createSessionPayload({
    userId: userRow.id,
    venueId,
    role: userRow.role,
    email: userRow.email ?? undefined,
    name: userRow.name,
  });
  const token = signSessionToken(payload);

  return {
    ok: true,
    user: {
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      role: userRow.role,
      venueId,
      venueSlug,
    },
    token,
    payload,
  };
}

/**
 * Authenticates an active staff member by PIN across `staff_members` and `local_users`.
 */
export async function loginWithPin(
  pin: string,
  options?: { venueId?: string; venueSlug?: string; staffId?: string; clientKey?: string },
  explicitDb?: DatabaseSync,
): Promise<LocalLoginResult> {
  const db = resolveDb(explicitDb);
  let targetVenueId = options?.venueId?.trim() || "";
  if (!targetVenueId && options?.venueSlug?.trim()) {
    const venue = db
      .prepare("SELECT id FROM venues WHERE slug = ? LIMIT 1")
      .get(options.venueSlug.trim()) as { id: string } | undefined;
    if (!venue) {
      return { ok: false, error: "Local no encontrado.", code: "VENUE_NOT_FOUND" };
    }
    targetVenueId = venue.id;
  }

  const venueScope = targetVenueId || "default";
  const clientKey = options?.clientKey?.trim();
  const throttleMap = getPinThrottleMap(db);
  const nowMs = Date.now();
  const venueThrottleKey = `venue:${venueScope}`;
  const clientThrottleKey = clientKey ? `client:${venueScope}:${clientKey}` : null;

  if (
    isBucketLocked(throttleMap, venueThrottleKey, nowMs) ||
    (clientThrottleKey && isBucketLocked(throttleMap, clientThrottleKey, nowMs))
  ) {
    return {
      ok: false,
      error: "Demasiados intentos fallidos. Esperá unos minutos e intentá nuevamente.",
      code: "RATE_LIMITED",
    };
  }

  const recordPinThrottleFailure = () => {
    const ts = Date.now();
    if (clientThrottleKey) {
      recordBucketFailure(throttleMap, clientThrottleKey, MAX_FAILED_ATTEMPTS, ts);
      recordBucketFailure(throttleMap, venueThrottleKey, MAX_VENUE_PIN_ATTEMPTS, ts);
    } else {
      recordBucketFailure(throttleMap, venueThrottleKey, MAX_FAILED_ATTEMPTS, ts);
    }
  };

  const clearPinThrottle = () => {
    if (clientThrottleKey) {
      throttleMap.delete(clientThrottleKey);
    }
    throttleMap.delete(venueThrottleKey);
  };

  const cleanPin = typeof pin === "string" ? pin.trim() : "";
  if (!/^\d{4,8}$/.test(cleanPin)) {
    recordPinThrottleFailure();
    return {
      ok: false,
      error: "PIN inválido.",
      code: "INVALID_PIN",
    };
  }

  const candidates: Array<{
    table: "staff_members" | "local_users";
    id: string;
    venueId: string;
    venueSlug: string;
    name: string;
    pinHash: string;
    failedAttempts: number;
    lockedUntil: string | null;
  }> = [];

  const staffSql = `
    SELECT sm.id, sm.venue_id, sm.name, sm.pin_hash, sm.failed_attempts, sm.locked_until, v.slug AS venue_slug
    FROM staff_members sm
    JOIN venues v ON v.id = sm.venue_id
    WHERE sm.active = 1
      ${targetVenueId ? "AND sm.venue_id = ?" : ""}
      ${options?.staffId ? "AND sm.id = ?" : ""}
  `;
  const staffParams: string[] = [];
  if (targetVenueId) staffParams.push(targetVenueId);
  if (options?.staffId) staffParams.push(options.staffId);
  const staffRows = db.prepare(staffSql).all(...staffParams) as Array<{
    id: string;
    venue_id: string;
    name: string;
    pin_hash: string;
    failed_attempts: number;
    locked_until: string | null;
    venue_slug: string;
  }>;
  for (const r of staffRows) {
    candidates.push({
      table: "staff_members",
      id: r.id,
      venueId: r.venue_id,
      venueSlug: r.venue_slug,
      name: r.name,
      pinHash: r.pin_hash,
      failedAttempts: r.failed_attempts,
      lockedUntil: r.locked_until,
    });
  }

  const localStaffSql = `
    SELECT lu.id, lu.venue_id, lu.name, lu.pin_hash, lu.failed_attempts, lu.locked_until, v.slug AS venue_slug
    FROM local_users lu
    JOIN venues v ON v.id = lu.venue_id
    WHERE lu.role = 'staff' AND lu.active = 1 AND lu.pin_hash IS NOT NULL
      ${targetVenueId ? "AND lu.venue_id = ?" : ""}
      ${options?.staffId ? "AND lu.id = ?" : ""}
  `;
  const localStaffRows = db.prepare(localStaffSql).all(...staffParams) as Array<{
    id: string;
    venue_id: string;
    name: string;
    pin_hash: string;
    failed_attempts: number;
    locked_until: string | null;
    venue_slug: string;
  }>;
  for (const r of localStaffRows) {
    candidates.push({
      table: "local_users",
      id: r.id,
      venueId: r.venue_id,
      venueSlug: r.venue_slug,
      name: r.name,
      pinHash: r.pin_hash,
      failedAttempts: r.failed_attempts,
      lockedUntil: r.locked_until,
    });
  }

  for (const candidate of candidates) {
    if (isLocked(candidate.lockedUntil)) {
      continue;
    }
    if (verifyPassword(cleanPin, candidate.pinHash)) {
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE "${candidate.table}" SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?`,
      ).run(now, candidate.id);
      clearPinThrottle();

      const payload = createSessionPayload({
        userId: candidate.id,
        venueId: candidate.venueId,
        role: "staff",
        name: candidate.name,
      });
      const token = signSessionToken(payload);

      return {
        ok: true,
        user: {
          id: candidate.id,
          email: null,
          name: candidate.name,
          role: "staff",
          venueId: candidate.venueId,
          venueSlug: candidate.venueSlug,
        },
        token,
        payload,
      };
    }
  }

  if (options?.staffId && candidates.length === 1) {
    recordFailedLoginAttempt(db, candidates[0].table, candidates[0].id, candidates[0].failedAttempts);
  } else {
    verifyPassword(cleanPin, DUMMY_PASSWORD_HASH);
  }
  recordPinThrottleFailure();

  return {
    ok: false,
    error: "PIN no reconocido o cuenta bloqueada.",
    code: "INVALID_PIN",
  };
}

/**
 * Verifies that a decoded session corresponds to an active user in SQLite and resolves their venue info.
 */
export function resolveActiveSessionUser(
  payload: LocalSessionPayload,
  explicitDb?: DatabaseSync,
): LocalAuthUser | null {
  const db = resolveDb(explicitDb);

  const localUser = db
    .prepare(
      `SELECT lu.id, lu.email, lu.name, lu.role, lu.venue_id, lu.active, v.slug AS venue_slug
       FROM local_users lu
       LEFT JOIN venues v ON v.id = lu.venue_id
       WHERE lu.id = ?
       LIMIT 1`,
    )
    .get(payload.userId) as
    | {
        id: string;
        email: string | null;
        name: string;
        role: "owner" | "staff";
        venue_id: string | null;
        active: number;
        venue_slug: string | null;
      }
    | undefined;

  if (localUser) {
    if (!localUser.active) return null;
    return {
      id: localUser.id,
      email: localUser.email,
      name: localUser.name,
      role: localUser.role,
      venueId: localUser.venue_id ?? payload.venueId,
      venueSlug: localUser.venue_slug ?? "",
    };
  }

  if (payload.role === "staff") {
    const staff = db
      .prepare(
        `SELECT sm.id, sm.name, sm.venue_id, sm.active, v.slug AS venue_slug
         FROM staff_members sm
         JOIN venues v ON v.id = sm.venue_id
         WHERE sm.id = ?
         LIMIT 1`,
      )
      .get(payload.userId) as
      | {
          id: string;
          name: string;
          venue_id: string;
          active: number;
          venue_slug: string;
        }
      | undefined;

    if (!staff || !staff.active) return null;
    return {
      id: staff.id,
      email: null,
      name: staff.name,
      role: "staff",
      venueId: staff.venue_id,
      venueSlug: staff.venue_slug,
    };
  }

  return null;
}

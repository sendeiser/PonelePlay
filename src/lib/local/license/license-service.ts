import type { DatabaseSync } from "node:sqlite";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import {
  CLOCK_ROLLBACK_TOLERANCE_MS,
  TRIAL_7D_LIMITS,
  TRIAL_DURATION_MS,
  type LicenseLimits,
} from "./constants";
import { getMachineId } from "./machine-id";
import { verifyLicenseKey } from "./verifier";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type LicenseErrorCode =
  | "CLOCK_ROLLBACK_DETECTED"
  | "LICENSE_EXPIRED"
  | "LICENSE_LIMIT_TV"
  | "LICENSE_LIMIT_GUESTS"
  | "INVALID_SIGNATURE"
  | "INVALID_FORMAT"
  | "INVALID_PAYLOAD"
  | "MACHINE_MISMATCH"
  | "LICENSE_INVALID";

export class LicenseError extends Error {
  readonly code: LicenseErrorCode;
  readonly detail: string;
  readonly statusCode: number;

  constructor(code: LicenseErrorCode, detail?: string, statusCode = 403) {
    super(code);
    this.name = "LicenseError";
    this.code = code;
    this.detail = detail ?? code;
    this.statusCode = statusCode;
  }
}

export interface LicenseStatus {
  valid: boolean;
  status: "trial" | "active" | "expired" | "invalid";
  plan: string;
  code: string | null;
  machineId: string;
  limits: LicenseLimits;
  maxTvs: number;
  maxGuests: number;
  activatedAt: number;
  expiresAt: number | null;
  lastSeenAt: number;
  clockRollbackDetected: boolean;
  daysRemaining: number | null;
}

export interface LocalLicensePolicy {
  assertCanPairPlayer: (db: DatabaseSync, venueId: string) => void;
  assertCanJoinGuest: (
    db: DatabaseSync,
    nightSessionId: string,
    participantKey: string,
  ) => void;
  assertCanOpenNight: (db: DatabaseSync, venueId: string) => void;
  onClockRollbackDetected: (db: DatabaseSync) => void;
}

export interface LocalLicenseRow {
  id: number;
  plan: string;
  license_key: string | null;
  machine_id: string;
  max_tvs: number;
  max_guests: number;
  activated_at: number;
  expires_at: number | null;
  last_seen_at: number;
  clock_rollback_detected: number;
  updated_at: string;
}

function normalizeMachineId(machineId: string): string {
  const cleaned = typeof machineId === "string" ? machineId.trim().toLowerCase() : "";
  if (!cleaned) {
    throw new LicenseError("MACHINE_MISMATCH", "El identificador de equipo es inválido.", 400);
  }
  return cleaned;
}

function computeDaysRemaining(expiresAt: number | null, nowMs: number): number | null {
  if (expiresAt === null) {
    return null;
  }
  if (nowMs >= expiresAt) {
    return 0;
  }
  return Math.max(0, Math.ceil((expiresAt - nowMs) / MS_PER_DAY));
}

function readLicenseRow(db: DatabaseSync): LocalLicenseRow | undefined {
  return db
    .prepare("SELECT * FROM local_license_state WHERE id = 1 LIMIT 1")
    .get() as LocalLicenseRow | undefined;
}

function persistClockRollback(db: DatabaseSync, tsIso: string): void {
  db.prepare(
    "UPDATE local_license_state SET clock_rollback_detected = 1, updated_at = ? WHERE id = 1",
  ).run(tsIso);
}

function assertNoClockRollback(
  db: DatabaseSync,
  row: LocalLicenseRow,
  nowMs: number,
): number {
  if (
    row.clock_rollback_detected === 1 ||
    nowMs < row.last_seen_at - CLOCK_ROLLBACK_TOLERANCE_MS
  ) {
    if (row.clock_rollback_detected !== 1) {
      persistClockRollback(db, new Date().toISOString());
    }
    throw new LicenseError(
      "CLOCK_ROLLBACK_DETECTED",
      "Se detectó un retroceso en el reloj del sistema. Corregí la fecha y hora para continuar.",
      403,
    );
  }

  return Math.max(row.last_seen_at, nowMs);
}

function evaluateExistingLicenseRow(
  db: DatabaseSync,
  row: LocalLicenseRow,
  machineId: string,
  nowMs: number,
  publicKeyPem?: string,
): LicenseStatus {
  const nextLastSeenAt = assertNoClockRollback(db, row, nowMs);
  const tsIso = new Date(nowMs).toISOString();

  if (!row.license_key || !row.license_key.trim()) {
    const effectiveActivatedAt = Math.min(row.activated_at, nextLastSeenAt);
    const maxTrialExpiresAt = effectiveActivatedAt + TRIAL_DURATION_MS;
    const normalizedExpiresAt =
      typeof row.expires_at === "number" && Number.isFinite(row.expires_at)
        ? Math.min(row.expires_at, maxTrialExpiresAt)
        : maxTrialExpiresAt;

    const needsUpdate =
      row.plan !== "trial_7d" ||
      row.machine_id !== machineId ||
      row.max_tvs !== TRIAL_7D_LIMITS.maxTvs ||
      row.max_guests !== TRIAL_7D_LIMITS.maxGuests ||
      row.activated_at !== effectiveActivatedAt ||
      row.expires_at !== normalizedExpiresAt ||
      nextLastSeenAt !== row.last_seen_at;

    if (needsUpdate) {
      db.prepare(
        `UPDATE local_license_state
         SET plan = 'trial_7d',
             machine_id = ?,
             max_tvs = ?,
             max_guests = ?,
             activated_at = ?,
             expires_at = ?,
             last_seen_at = MAX(last_seen_at, ?),
             updated_at = ?
         WHERE id = 1`,
      ).run(
        machineId,
        TRIAL_7D_LIMITS.maxTvs,
        TRIAL_7D_LIMITS.maxGuests,
        effectiveActivatedAt,
        normalizedExpiresAt,
        nextLastSeenAt,
        tsIso,
      );
    }

    const isExpired = nowMs > normalizedExpiresAt;
    return {
      valid: !isExpired,
      status: isExpired ? "expired" : "trial",
      plan: "trial_7d",
      code: isExpired ? "LICENSE_EXPIRED" : null,
      machineId,
      limits: { ...TRIAL_7D_LIMITS },
      maxTvs: TRIAL_7D_LIMITS.maxTvs,
      maxGuests: TRIAL_7D_LIMITS.maxGuests,
      activatedAt: effectiveActivatedAt,
      expiresAt: normalizedExpiresAt,
      lastSeenAt: nextLastSeenAt,
      clockRollbackDetected: false,
      daysRemaining: computeDaysRemaining(normalizedExpiresAt, nowMs),
    };
  }

  const verified = verifyLicenseKey(row.license_key, machineId, publicKeyPem, nowMs);

  if (verified.valid) {
    const needsSync =
      row.plan !== verified.plan ||
      row.machine_id !== machineId ||
      row.max_tvs !== verified.limits.maxTvs ||
      row.max_guests !== verified.limits.maxGuests ||
      row.expires_at !== verified.expiresAt ||
      nextLastSeenAt !== row.last_seen_at;

    if (needsSync) {
      db.prepare(
        `UPDATE local_license_state
         SET plan = ?,
             machine_id = ?,
             max_tvs = ?,
             max_guests = ?,
             expires_at = ?,
             last_seen_at = MAX(last_seen_at, ?),
             updated_at = ?
         WHERE id = 1`,
      ).run(
        verified.plan,
        machineId,
        verified.limits.maxTvs,
        verified.limits.maxGuests,
        verified.expiresAt,
        nextLastSeenAt,
        tsIso,
      );
    }

    return {
      valid: true,
      status: "active",
      plan: verified.plan,
      code: null,
      machineId,
      limits: { ...verified.limits },
      maxTvs: verified.limits.maxTvs,
      maxGuests: verified.limits.maxGuests,
      activatedAt: row.activated_at,
      expiresAt: verified.expiresAt,
      lastSeenAt: nextLastSeenAt,
      clockRollbackDetected: false,
      daysRemaining: computeDaysRemaining(verified.expiresAt, nowMs),
    };
  }

  if (nextLastSeenAt !== row.last_seen_at) {
    db.prepare(
      "UPDATE local_license_state SET last_seen_at = MAX(last_seen_at, ?), updated_at = ? WHERE id = 1",
    ).run(nextLastSeenAt, tsIso);
  }

  if (verified.status === "expired") {
    return {
      valid: false,
      status: "expired",
      plan: verified.plan,
      code: "LICENSE_EXPIRED",
      machineId,
      limits: { ...verified.limits },
      maxTvs: verified.limits.maxTvs,
      maxGuests: verified.limits.maxGuests,
      activatedAt: row.activated_at,
      expiresAt: verified.expiresAt,
      lastSeenAt: nextLastSeenAt,
      clockRollbackDetected: false,
      daysRemaining: 0,
    };
  }

  return {
    valid: false,
    status: "invalid",
    plan: row.plan,
    code: verified.code,
    machineId,
    limits: { maxTvs: 0, maxGuests: 0 },
    maxTvs: 0,
    maxGuests: 0,
    activatedAt: row.activated_at,
    expiresAt: row.expires_at,
    lastSeenAt: nextLastSeenAt,
    clockRollbackDetected: false,
    daysRemaining: 0,
  };
}

/**
 * Seeds the 7-day trial (`trial_7d`, max 1 TV, max 15 guests) if no row exists in `local_license_state`.
 * If a row already exists (including legacy unsigned `trial` rows), evaluates and normalizes it
 * without resetting `activated_at`, `expires_at`, or `clock_rollback_detected`.
 */
export function initializeTrialIfNeeded(
  db: DatabaseSync,
  machineId: string,
  nowMs: number = Date.now(),
): LicenseStatus {
  ensureDbSchemaReady(db);
  const normalizedId = normalizeMachineId(machineId);
  const existing = readLicenseRow(db);

  if (!existing) {
    const expiresAt = nowMs + TRIAL_DURATION_MS;
    const tsIso = new Date(nowMs).toISOString();
    db.prepare(
      `INSERT INTO local_license_state (
         id, plan, license_key, machine_id, max_tvs, max_guests,
         activated_at, expires_at, last_seen_at, clock_rollback_detected, updated_at
       ) VALUES (1, 'trial_7d', NULL, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run(
      normalizedId,
      TRIAL_7D_LIMITS.maxTvs,
      TRIAL_7D_LIMITS.maxGuests,
      nowMs,
      expiresAt,
      nowMs,
      tsIso,
    );

    return {
      valid: true,
      status: "trial",
      plan: "trial_7d",
      code: null,
      machineId: normalizedId,
      limits: { ...TRIAL_7D_LIMITS },
      maxTvs: TRIAL_7D_LIMITS.maxTvs,
      maxGuests: TRIAL_7D_LIMITS.maxGuests,
      activatedAt: nowMs,
      expiresAt,
      lastSeenAt: nowMs,
      clockRollbackDetected: false,
      daysRemaining: computeDaysRemaining(expiresAt, nowMs),
    };
  }

  return evaluateExistingLicenseRow(db, existing, normalizedId, nowMs);
}

/**
 * Validates and activates an offline Ed25519 `PPL1` license key for `machineId`.
 * Rejects activation with `CLOCK_ROLLBACK_DETECTED`, `INVALID_SIGNATURE`, `MACHINE_MISMATCH`,
 * `LICENSE_EXPIRED`, or `INVALID_FORMAT`/`INVALID_PAYLOAD` without overwriting prior valid state.
 */
export function activateLicenseKey(
  db: DatabaseSync,
  key: string,
  machineId: string,
  nowMs: number = Date.now(),
  publicKeyPem?: string,
): LicenseStatus {
  ensureDbSchemaReady(db);
  const normalizedId = normalizeMachineId(machineId);
  const existing = readLicenseRow(db);

  let nextLastSeenAt = nowMs;
  if (existing) {
    nextLastSeenAt = assertNoClockRollback(db, existing, nowMs);
    if (nextLastSeenAt !== existing.last_seen_at) {
      db.prepare(
        "UPDATE local_license_state SET last_seen_at = MAX(last_seen_at, ?), updated_at = ? WHERE id = 1",
      ).run(nextLastSeenAt, new Date(nowMs).toISOString());
    }
  }

  const cleanKey = typeof key === "string" ? key.trim() : "";
  const verified = verifyLicenseKey(cleanKey, normalizedId, publicKeyPem, nowMs);
  if (!verified.valid) {
    throw new LicenseError(verified.code, verified.error, 400);
  }

  const tsIso = new Date(nowMs).toISOString();
  db.prepare(
    `INSERT INTO local_license_state (
       id, plan, license_key, machine_id, max_tvs, max_guests,
       activated_at, expires_at, last_seen_at, clock_rollback_detected, updated_at
     ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(id) DO UPDATE SET
       plan = excluded.plan,
       license_key = excluded.license_key,
       machine_id = excluded.machine_id,
       max_tvs = excluded.max_tvs,
       max_guests = excluded.max_guests,
       activated_at = excluded.activated_at,
       expires_at = excluded.expires_at,
       last_seen_at = MAX(local_license_state.last_seen_at, excluded.last_seen_at),
       updated_at = excluded.updated_at`,
  ).run(
    verified.plan,
    cleanKey,
    normalizedId,
    verified.limits.maxTvs,
    verified.limits.maxGuests,
    nowMs,
    verified.expiresAt,
    nextLastSeenAt,
    tsIso,
  );

  return {
    valid: true,
    status: "active",
    plan: verified.plan,
    code: null,
    machineId: normalizedId,
    limits: { ...verified.limits },
    maxTvs: verified.limits.maxTvs,
    maxGuests: verified.limits.maxGuests,
    activatedAt: nowMs,
    expiresAt: verified.expiresAt,
    lastSeenAt: nextLastSeenAt,
    clockRollbackDetected: false,
    daysRemaining: computeDaysRemaining(verified.expiresAt, nowMs),
  };
}

/**
 * Reads and verifies the current license state, enforcing monotonic `last_seen_at`
 * and throwing `CLOCK_ROLLBACK_DETECTED` if the system clock moved backward > 300s.
 */
export function getCurrentLicenseStatus(
  db: DatabaseSync,
  machineId: string,
  nowMs: number = Date.now(),
  publicKeyPem?: string,
): LicenseStatus {
  ensureDbSchemaReady(db);
  const normalizedId = normalizeMachineId(machineId);
  const existing = readLicenseRow(db);

  if (!existing) {
    return initializeTrialIfNeeded(db, normalizedId, nowMs);
  }

  return evaluateExistingLicenseRow(db, existing, normalizedId, nowMs, publicKeyPem);
}

/**
 * Durably marks `clock_rollback_detected = 1` outside an aborted RPC transaction.
 */
export function markClockRollbackDetected(db: DatabaseSync, nowMs: number = Date.now()): void {
  ensureDbSchemaReady(db);
  const existing = readLicenseRow(db);
  if (existing && existing.clock_rollback_detected !== 1) {
    persistClockRollback(db, new Date(nowMs).toISOString());
  }
}

/**
 * Returns the raw license state row (only for non-secret summary fallback when rollback blocks status).
 */
export function getLicenseStateMetadata(db: DatabaseSync): Pick<
  LocalLicenseRow,
  "plan" | "activated_at" | "expires_at" | "last_seen_at" | "clock_rollback_detected"
> | null {
  ensureDbSchemaReady(db);
  const row = readLicenseRow(db);
  if (!row) return null;
  return {
    plan: row.plan,
    activated_at: row.activated_at,
    expires_at: row.expires_at,
    last_seen_at: row.last_seen_at,
    clock_rollback_detected: row.clock_rollback_detected,
  };
}

function assertActiveLicense(db: DatabaseSync): LicenseStatus {
  const status = getCurrentLicenseStatus(db, getMachineId());
  if (status.status === "expired") {
    throw new LicenseError(
      "LICENSE_EXPIRED",
      "Tu licencia o período de prueba de 7 días ha expirado.",
      403,
    );
  }
  if (!status.valid) {
    throw new LicenseError(
      (status.code as LicenseErrorCode) || "LICENSE_INVALID",
      "La licencia actual no es válida para este equipo.",
      403,
    );
  }
  return status;
}

function resolveLicenseForOpenNightGuestJoin(
  db: DatabaseSync,
  nightSessionId: string,
): LicenseStatus {
  // Always enforces clock rollback and verifies license signature/machine binding first
  const status = getCurrentLicenseStatus(db, getMachineId());
  if (status.status === "expired") {
    const night = db
      .prepare("SELECT status FROM night_sessions WHERE id = ? LIMIT 1")
      .get(nightSessionId) as { status?: string } | undefined;
    if (night?.status === "open") {
      // Spec §3 mid-night grace: allow guests to join an already-open night_session up to maxGuests
      return status;
    }
    throw new LicenseError(
      "LICENSE_EXPIRED",
      "Tu licencia o período de prueba de 7 días ha expirado.",
      403,
    );
  }
  if (!status.valid) {
    throw new LicenseError(
      (status.code as LicenseErrorCode) || "LICENSE_INVALID",
      "La licencia actual no es válida para este equipo.",
      403,
    );
  }
  return status;
}

/**
 * Builds the Task 7 license policy hook consumed by `src/lib/local/db/rpcs.ts`.
 */
export function createLocalLicensePolicyHook(): LocalLicensePolicy {
  return {
    assertCanOpenNight(db: DatabaseSync) {
      assertActiveLicense(db);
    },

    assertCanPairPlayer(db: DatabaseSync, venueId: string) {
      const status = assertActiveLicense(db);
      const countRow = db
        .prepare(
          "SELECT count(*) AS c FROM player_devices WHERE venue_id = ? AND revoked_at IS NULL",
        )
        .get(venueId) as { c: number } | undefined;
      const activeTvs = Number(countRow?.c ?? 0);
      if (activeTvs >= status.limits.maxTvs) {
        throw new LicenseError(
          "LICENSE_LIMIT_TV",
          `Tu plan permite hasta ${status.limits.maxTvs} TV(s) conectadas.`,
          403,
        );
      }
    },

    assertCanJoinGuest(db: DatabaseSync, nightSessionId: string, participantKey: string) {
      const status = resolveLicenseForOpenNightGuestJoin(db, nightSessionId);
      const existing = db
        .prepare(
          "SELECT id FROM participants WHERE night_session_id = ? AND auth_user_id = ? LIMIT 1",
        )
        .get(nightSessionId, participantKey);
      if (existing) {
        return;
      }

      const countRow = db
        .prepare("SELECT count(DISTINCT auth_user_id) AS c FROM participants WHERE night_session_id = ?")
        .get(nightSessionId) as { c: number } | undefined;
      const uniqueGuests = Number(countRow?.c ?? 0);
      if (uniqueGuests >= status.limits.maxGuests) {
        throw new LicenseError(
          "LICENSE_LIMIT_GUESTS",
          `Tu plan permite hasta ${status.limits.maxGuests} invitados por noche.`,
          403,
        );
      }
    },

    onClockRollbackDetected(db: DatabaseSync) {
      markClockRollbackDetected(db);
    },
  };
}

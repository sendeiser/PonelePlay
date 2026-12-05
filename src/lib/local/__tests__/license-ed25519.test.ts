// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeLocalDb, getLocalDb } from "../db/connection";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import {
  executeLocalRpc,
  registerLocalLicensePolicyHook,
  resetLocalLicensePolicyHook,
} from "../db/rpcs";
import { setupInitialOwnerAndVenue } from "../auth/local-auth-service";
import {
  createSessionPayload,
  LOCAL_SESSION_COOKIE_NAME,
  signSessionToken,
} from "../auth/session";
import {
  CLOCK_ROLLBACK_TOLERANCE_MS,
  EMBEDDED_PUBLIC_KEY_PEM,
  getLicensePublicKeyPem,
  TRIAL_7D_LIMITS,
  TRIAL_DURATION_MS,
} from "../license/constants";
import {
  getMachineId,
  resetMachineIdCacheForTests,
} from "../license/machine-id";
import { verifyLicenseKey } from "../license/verifier";
import {
  activateLicenseKey,
  getCurrentLicenseStatus,
  initializeTrialIfNeeded,
} from "../license/license-service";
import {
  GET as localLicenseGet,
  POST as localLicensePost,
} from "../../../app/api/local/license/route";

function generateTestKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey,
  };
}

function signTestLicenseToken(
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
): string {
  const payloadB64Url = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = Buffer.from(`PPL1.${payloadB64Url}`, "utf8");
  const signature = crypto.sign(null, signingInput, privateKey).toString("base64url");
  return `PPL1.${payloadB64Url}.${signature}`;
}

function mutateB64UrlChar(segment: string, index: number): string {
  const current = segment[index];
  const replacement = current === "A" ? "B" : "A";
  return segment.slice(0, index) + replacement + segment.slice(index + 1);
}

describe("Task 7: Ed25519 PPL1 license engine, machineId, clock rollback and RPC limits", () => {
  let tempDir: string;
  const originalRuntime = process.env.PONELEPLAY_RUNTIME;
  const originalPublicRuntime = process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
  const originalDataDir = process.env.PONELEPLAY_DATA_DIR;
  const originalSessionSecret = process.env.PONELEPLAY_SESSION_SECRET;
  const originalPubKey = process.env.PONELEPLAY_LICENSE_PUBKEY_PEM;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-lic-"));
    process.env.PONELEPLAY_RUNTIME = "local";
    process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = "local";
    process.env.PONELEPLAY_DATA_DIR = tempDir;
    delete process.env.PONELEPLAY_SESSION_SECRET;
    delete process.env.PONELEPLAY_LICENSE_PUBKEY_PEM;
    resetMachineIdCacheForTests();
    registerLocalLicensePolicyHook();
  });

  afterEach(() => {
    resetLocalLicensePolicyHook();
    resetMachineIdCacheForTests();
    closeLocalDb();

    const restore = (key: string, val: string | undefined) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restore("PONELEPLAY_RUNTIME", originalRuntime);
    restore("NEXT_PUBLIC_PONELEPLAY_RUNTIME", originalPublicRuntime);
    restore("PONELEPLAY_DATA_DIR", originalDataDir);
    restore("PONELEPLAY_SESSION_SECRET", originalSessionSecret);
    restore("PONELEPLAY_LICENSE_PUBKEY_PEM", originalPubKey);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedVenue(db: DatabaseSync, slug = "lic-venue"): { venueId: string; ownerId: string } {
    ensureDbSchemaReady(db);
    const venueId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO venues (id, owner_id, name, slug, accent_color) VALUES (?, ?, ?, ?, ?)",
    ).run(venueId, ownerId, "Bar Licencia", slug, "#FFB703");
    db.prepare("INSERT OR IGNORE INTO venue_settings (venue_id) VALUES (?)").run(venueId);
    return { venueId, ownerId };
  }

  it("constants and getMachineId() produce deterministic 64-char SHA-256 hex lowercase IDs", () => {
    expect(CLOCK_ROLLBACK_TOLERANCE_MS).toBe(300_000);
    expect(TRIAL_DURATION_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(TRIAL_7D_LIMITS).toEqual({ maxTvs: 1, maxGuests: 15 });
    expect(EMBEDDED_PUBLIC_KEY_PEM).toContain("-----BEGIN PUBLIC KEY-----");
    expect(getLicensePublicKeyPem()).toBe(EMBEDDED_PUBLIC_KEY_PEM);

    const idA1 = getMachineId("bar-pc-alpha");
    const idA2 = getMachineId("bar-pc-alpha");
    const idB = getMachineId("bar-pc-beta");

    expect(idA1).toMatch(/^[a-f0-9]{64}$/);
    expect(idA1).toBe(idA2);
    expect(idA1).not.toBe(idB);

    // Host machineId without override is deterministic and cached
    const hostId1 = getMachineId();
    const hostId2 = getMachineId();
    expect(hostId1).toMatch(/^[a-f0-9]{64}$/);
    expect(hostId1).toBe(hostId2);

    // Fallback when Windows registry fails still yields deterministic 64-char SHA-256
    resetMachineIdCacheForTests();
    const fallbackId1 = getMachineId(undefined, {
      forceFallback: true,
      hostname: "bar-caja-01",
      mac: "aa:bb:cc:dd:ee:ff",
    });
    resetMachineIdCacheForTests();
    const fallbackId2 = getMachineId(undefined, {
      forceFallback: true,
      hostname: "bar-caja-01",
      mac: "aa:bb:cc:dd:ee:ff",
    });
    expect(fallbackId1).toMatch(/^[a-f0-9]{64}$/);
    expect(fallbackId1).toBe(fallbackId2);
  });

  it("Review Focus #5 (crypto): verifies valid PPL1 keys and rejects tampered payload/sig, machine mismatch, and expired keys", () => {
    const { publicKeyPem, privateKey } = generateTestKeypair();
    const machineId = getMachineId("venue-machine-1");
    const otherMachineId = getMachineId("venue-machine-2");
    const nowMs = 1_780_000_000_000;
    const expiresAt = nowMs + 30 * 24 * 60 * 60 * 1000;

    const monthlyToken = signTestLicenseToken(
      {
        v: 1,
        licenseId: "lic-001",
        machineId,
        plan: "monthly",
        issuedAt: nowMs,
        expiresAt,
        limits: { maxTvs: 3, maxGuests: 120 },
      },
      privateKey,
    );

    const verifiedMonthly = verifyLicenseKey(monthlyToken, machineId, publicKeyPem, nowMs);
    expect(verifiedMonthly).toMatchObject({
      valid: true,
      status: "active",
      plan: "monthly",
      expiresAt,
      limits: { maxTvs: 3, maxGuests: 120 },
    });

    const lifetimeToken = signTestLicenseToken(
      {
        v: 1,
        licenseId: "lic-002",
        machineId,
        plan: "lifetime",
        issuedAt: nowMs,
        expiresAt: null,
        limits: { maxTvs: 5, maxGuests: 500 },
      },
      privateKey,
    );
    const verifiedLifetime = verifyLicenseKey(
      lifetimeToken,
      machineId,
      publicKeyPem,
      nowMs + 3650 * 24 * 60 * 60 * 1000,
    );
    expect(verifiedLifetime).toMatchObject({
      valid: true,
      status: "active",
      plan: "lifetime",
      expiresAt: null,
      limits: { maxTvs: 5, maxGuests: 500 },
    });

    // Alter 1 byte in payload (middle & last char) -> INVALID_SIGNATURE
    const parts = monthlyToken.split(".");
    expect(parts).toHaveLength(3);
    const tamperedPayloadMid = `${parts[0]}.${mutateB64UrlChar(parts[1], 10)}.${parts[2]}`;
    const tamperedPayloadEnd = `${parts[0]}.${mutateB64UrlChar(parts[1], parts[1].length - 1)}.${parts[2]}`;
    expect(verifyLicenseKey(tamperedPayloadMid, machineId, publicKeyPem, nowMs)).toMatchObject({
      valid: false,
      status: "invalid",
      code: "INVALID_SIGNATURE",
    });
    expect(verifyLicenseKey(tamperedPayloadEnd, machineId, publicKeyPem, nowMs)).toMatchObject({
      valid: false,
      status: "invalid",
      code: "INVALID_SIGNATURE",
    });

    // Alter 1 byte in signature -> INVALID_SIGNATURE
    const tamperedSig = `${parts[0]}.${parts[1]}.${mutateB64UrlChar(parts[2], 8)}`;
    expect(verifyLicenseKey(tamperedSig, machineId, publicKeyPem, nowMs)).toMatchObject({
      valid: false,
      status: "invalid",
      code: "INVALID_SIGNATURE",
    });

    // Wrong format -> INVALID_FORMAT
    expect(verifyLicenseKey("INVALID-KEY", machineId, publicKeyPem, nowMs)).toMatchObject({
      valid: false,
      status: "invalid",
      code: "INVALID_FORMAT",
    });

    // Mismatched machineId -> MACHINE_MISMATCH
    expect(verifyLicenseKey(monthlyToken, otherMachineId, publicKeyPem, nowMs)).toMatchObject({
      valid: false,
      status: "invalid",
      code: "MACHINE_MISMATCH",
    });

    // Expired monthly license -> status: "expired"
    const expiredCheck = verifyLicenseKey(monthlyToken, machineId, publicKeyPem, expiresAt + 1);
    expect(expiredCheck).toMatchObject({
      valid: false,
      status: "expired",
      code: "LICENSE_EXPIRED",
      plan: "monthly",
      expiresAt,
      limits: { maxTvs: 3, maxGuests: 120 },
    });

    // Env var override for public key works when explicit arg is omitted (including escaped \n)
    process.env.PONELEPLAY_LICENSE_PUBKEY_PEM = publicKeyPem.trim().replace(/\n/g, "\\n");
    expect(getLicensePublicKeyPem()).toBe(publicKeyPem.trim());
    expect(verifyLicenseKey(monthlyToken, machineId, undefined, nowMs)).toMatchObject({
      valid: true,
      status: "active",
    });
  });

  it("Review Focus #5 (anti-tampering & clock rollback): enforces monotonic last_seen_at, blocks activateLicenseKey & RPCs on >300s rollback", () => {
    const { publicKeyPem, privateKey } = generateTestKeypair();
    process.env.PONELEPLAY_LICENSE_PUBKEY_PEM = publicKeyPem;

    const db = getLocalDb();
    const { venueId } = seedVenue(db, "rollback-bar");
    const machineId = getMachineId();
    const t0 = Date.now() + 1_000_000;

    const trial = initializeTrialIfNeeded(db, machineId, t0);
    expect(trial).toMatchObject({
      valid: true,
      status: "trial",
      plan: "trial_7d",
      limits: { maxTvs: 1, maxGuests: 15 },
      activatedAt: t0,
      expiresAt: t0 + TRIAL_DURATION_MS,
      lastSeenAt: t0,
      clockRollbackDetected: false,
    });

    // Re-calling initializeTrialIfNeeded does NOT reset trial dates
    const t1 = t0 + 60_000;
    const trialAgain = initializeTrialIfNeeded(db, machineId, t1);
    expect(trialAgain.activatedAt).toBe(t0);
    expect(trialAgain.expiresAt).toBe(t0 + TRIAL_DURATION_MS);
    expect(trialAgain.lastSeenAt).toBe(t1);

    // Small drift within tolerance (<= 300_000 ms) is accepted and keeps last_seen_at monotonic
    const withinTolerance = getCurrentLicenseStatus(db, machineId, t1 - 150_000);
    expect(withinTolerance.valid).toBe(true);
    expect(withinTolerance.lastSeenAt).toBe(t1);

    // Unsigned tampering in SQLite (e.g. changing plan='lifetime' with NULL key) is neutralized
    db.prepare(
      "UPDATE local_license_state SET plan = 'lifetime', max_tvs = 99, max_guests = 9999, expires_at = NULL WHERE id = 1",
    ).run();
    const neutralized = getCurrentLicenseStatus(db, machineId, t1 + 1000);
    expect(neutralized).toMatchObject({
      plan: "trial_7d",
      limits: { maxTvs: 1, maxGuests: 15 },
    });

    // Clock rollback > 300_000 ms throws CLOCK_ROLLBACK_DETECTED, persists flag, and blocks activateLicenseKey + RPCs
    const rolledBackNow = t1 - CLOCK_ROLLBACK_TOLERANCE_MS - 1;
    expect(() => getCurrentLicenseStatus(db, machineId, rolledBackNow)).toThrow(
      "CLOCK_ROLLBACK_DETECTED",
    );

    const dbRow = db
      .prepare("SELECT clock_rollback_detected, last_seen_at FROM local_license_state WHERE id = 1")
      .get() as { clock_rollback_detected: number; last_seen_at: number };
    expect(dbRow.clock_rollback_detected).toBe(1);
    expect(dbRow.last_seen_at).toBe(t1 + 1000);

    const validKey = signTestLicenseToken(
      {
        v: 1,
        licenseId: "lic-blocked",
        machineId,
        plan: "lifetime",
        issuedAt: t1,
        expiresAt: null,
        limits: { maxTvs: 4, maxGuests: 200 },
      },
      privateKey,
    );
    expect(() => activateLicenseKey(db, validKey, machineId, t1 + 2000)).toThrow(
      "CLOCK_ROLLBACK_DETECTED",
    );

    // Protected RPCs are blocked when clock rollback is active
    const openNightBlocked = executeLocalRpc(db, "owner_open_night", { p_venue_slug: "rollback-bar" });
    expect(openNightBlocked.error?.code).toBe("CLOCK_ROLLBACK_DETECTED");

    const pairBlocked = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "TV Rollback",
    });
    expect(pairBlocked.error?.code).toBe("CLOCK_ROLLBACK_DETECTED");
  });

  it("persists clock_rollback_detected durably when an RPC detects rollback inside a rolled-back transaction", () => {
    const db = getLocalDb();
    seedVenue(db, "tx-rollback-bar");
    const machineId = getMachineId();

    // Seed last_seen_at 15 minutes in the future relative to Date.now()
    const futureMs = Date.now() + 900_000;
    initializeTrialIfNeeded(db, machineId, futureMs);

    const res = executeLocalRpc(db, "owner_open_night", { p_venue_slug: "tx-rollback-bar" });
    expect(res.error?.code).toBe("CLOCK_ROLLBACK_DETECTED");

    const row = db
      .prepare("SELECT clock_rollback_detected FROM local_license_state WHERE id = 1")
      .get() as { clock_rollback_detected: number };
    expect(row.clock_rollback_detected).toBe(1);

    const openNights = db
      .prepare("SELECT count(*) AS c FROM night_sessions")
      .get() as { c: number };
    expect(openNights.c).toBe(0);
  });

  it("Review Focus #5 (trial_7d RPC caps & upgrade): enforces max 1 TV and 15 unique guests in trial_7d, and lifts caps after activating signed PPL1 key", () => {
    const { publicKeyPem, privateKey } = generateTestKeypair();
    process.env.PONELEPLAY_LICENSE_PUBKEY_PEM = publicKeyPem;

    const db = getLocalDb();
    const { venueId } = seedVenue(db, "trial-bar");
    const machineId = getMachineId();
    const nowMs = Date.now();

    // Seed legacy 14-day "trial" row (as lan-info.ts does) and verify normalization to 7-day trial_7d
    db.prepare(
      `INSERT INTO local_license_state (
         id, plan, license_key, machine_id, max_tvs, max_guests,
         activated_at, expires_at, last_seen_at, clock_rollback_detected
       ) VALUES (1, 'trial', NULL, 'legacy-32-char-id', 1, 15, ?, ?, ?, 0)`,
    ).run(nowMs, nowMs + 14 * 24 * 60 * 60 * 1000, nowMs);

    const normalizedTrial = getCurrentLicenseStatus(db, machineId, nowMs + 1000);
    expect(normalizedTrial).toMatchObject({
      valid: true,
      status: "trial",
      plan: "trial_7d",
      limits: { maxTvs: 1, maxGuests: 15 },
      expiresAt: nowMs + TRIAL_DURATION_MS,
    });

    const openNight = executeLocalRpc(db, "owner_open_night", { p_venue_slug: "trial-bar" });
    expect(openNight.error).toBeNull();

    // 1st TV via confirm_tv_pairing_code succeeds
    const reqCode = executeLocalRpc(db, "request_tv_pairing_code", {
      p_venue_slug: "trial-bar",
      p_device_name: "TV Principal",
    });
    const code = (reqCode.data as { code: string }).code;
    const tv1 = executeLocalRpc(db, "confirm_tv_pairing_code", {
      p_venue_slug: "trial-bar",
      p_code: code,
    });
    expect(tv1.error).toBeNull();
    expect((tv1.data as { ok: boolean }).ok).toBe(true);

    // 2nd TV via owner_pair_player AND confirm_tv_pairing_code fail with LICENSE_LIMIT_TV
    const tv2Direct = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "TV Dos",
    });
    expect(tv2Direct.error?.code).toBe("LICENSE_LIMIT_TV");
    expect(tv2Direct.error?.message).toBe("LICENSE_LIMIT_TV");

    const reqCode2 = executeLocalRpc(db, "request_tv_pairing_code", {
      p_venue_slug: "trial-bar",
      p_device_name: "TV Dos",
    });
    const tv2Pairing = executeLocalRpc(db, "confirm_tv_pairing_code", {
      p_venue_slug: "trial-bar",
      p_code: (reqCode2.data as { code: string }).code,
    });
    expect(tv2Pairing.error?.code).toBe("LICENSE_LIMIT_TV");

    // Revoking the 1st TV frees the 1-TV slot in trial_7d
    const tv1DeviceId = (tv1.data as { deviceId: string }).deviceId;
    const revoke1 = executeLocalRpc(db, "owner_revoke_player", { p_device_id: tv1DeviceId });
    expect(revoke1.error).toBeNull();

    const tvReplacement = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "TV Reemplazo",
    });
    expect(tvReplacement.error).toBeNull();

    // Now the 1-TV slot is full again
    const tvOverLimit = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "TV Extra",
    });
    expect(tvOverLimit.error?.code).toBe("LICENSE_LIMIT_TV");

    // Up to 15 unique guests pass in the session
    for (let i = 1; i <= 15; i += 1) {
      const joinOk = executeLocalRpc(db, "join_night", {
        p_venue_slug: "trial-bar",
        p_participant_key: `guest-${i}`,
      });
      expect(joinOk.error).toBeNull();
    }

    // Re-joining an existing guest still succeeds
    const rejoinExisting = executeLocalRpc(db, "join_night", {
      p_venue_slug: "trial-bar",
      p_participant_key: "guest-1",
    });
    expect(rejoinExisting.error).toBeNull();

    // 16th unique guest fails with LICENSE_LIMIT_GUESTS
    const guest16 = executeLocalRpc(db, "join_night", {
      p_venue_slug: "trial-bar",
      p_participant_key: "guest-16",
    });
    expect(guest16.error?.code).toBe("LICENSE_LIMIT_GUESTS");
    expect(guest16.error?.message).toBe("LICENSE_LIMIT_GUESTS");

    // Activate monthly license with maxTvs: 2, maxGuests: 50
    const upgradedKey = signTestLicenseToken(
      {
        v: 1,
        licenseId: "lic-pro-1",
        machineId,
        plan: "monthly",
        issuedAt: nowMs,
        expiresAt: nowMs + 30 * 24 * 60 * 60 * 1000,
        limits: { maxTvs: 2, maxGuests: 50 },
      },
      privateKey,
    );
    const activated = activateLicenseKey(db, upgradedKey, machineId, nowMs + 2000);
    expect(activated).toMatchObject({
      valid: true,
      status: "active",
      plan: "monthly",
      limits: { maxTvs: 2, maxGuests: 50 },
    });

    // Now 2nd TV and 16th guest succeed, while 3rd TV hits LICENSE_LIMIT_TV
    const tv2After = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "TV Dos",
    });
    expect(tv2After.error).toBeNull();

    const tv3After = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "TV Tres",
    });
    expect(tv3After.error?.code).toBe("LICENSE_LIMIT_TV");

    const guest16After = executeLocalRpc(db, "join_night", {
      p_venue_slug: "trial-bar",
      p_participant_key: "guest-16",
    });
    expect(guest16After.error).toBeNull();

    // Tampering DB max_tvs=99 does not bypass the signed token limits
    db.prepare("UPDATE local_license_state SET max_tvs = 99 WHERE id = 1").run();
    const tv3Tampered = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "TV Tamper",
    });
    expect(tv3Tampered.error?.code).toBe("LICENSE_LIMIT_TV");

    // Expired license mid-night grace (Spec §3):
    // - join_night allows guests up to maxGuests on an already-open night
    // - exceeding maxGuests still fails with LICENSE_LIMIT_GUESTS
    // - opening a new night or pairing a new TV remains blocked with LICENSE_EXPIRED
    const expiredKey = signTestLicenseToken(
      {
        v: 1,
        licenseId: "lic-exp",
        machineId,
        plan: "monthly",
        issuedAt: nowMs - 10_000,
        expiresAt: nowMs + 60_000,
        limits: { maxTvs: 10, maxGuests: 17 },
      },
      privateKey,
    );
    activateLicenseKey(db, expiredKey, machineId, nowMs + 3000);
    const spyNow = vi.spyOn(Date, "now").mockReturnValue(nowMs + 120_000);
    try {
      const graceJoin = executeLocalRpc(db, "join_night", {
        p_venue_slug: "trial-bar",
        p_participant_key: "guest-17",
      });
      expect(graceJoin.error).toBeNull();

      const graceCapBlocked = executeLocalRpc(db, "join_night", {
        p_venue_slug: "trial-bar",
        p_participant_key: "guest-18",
      });
      expect(graceCapBlocked.error?.code).toBe("LICENSE_LIMIT_GUESTS");

      const expiredPair = executeLocalRpc(db, "owner_pair_player", {
        p_venue_id: venueId,
        p_name: "TV Expired",
      });
      expect(expiredPair.error?.code).toBe("LICENSE_EXPIRED");

      // Closing and attempting to open a new night while expired is blocked with LICENSE_EXPIRED
      executeLocalRpc(db, "owner_close_night", { p_venue_id: venueId });
      const expiredOpen = executeLocalRpc(db, "owner_open_night", {
        p_venue_id: venueId,
      });
      expect(expiredOpen.error?.code).toBe("LICENSE_EXPIRED");
    } finally {
      spyNow.mockRestore();
    }
  });

  it("/api/local/license fails closed (404) outside local runtime, enforces owner/staff auth, and activates PPL1 keys", async () => {
    const { publicKeyPem, privateKey } = generateTestKeypair();
    process.env.PONELEPLAY_LICENSE_PUBKEY_PEM = publicKeyPem;

    // 1. Fail closed 404 when !isLocalRuntime()
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;

    const r404Get = await localLicenseGet(new NextRequest("http://localhost:3000/api/local/license"));
    expect(r404Get.status).toBe(404);

    const r404Post = await localLicensePost(
      new NextRequest("http://localhost:3000/api/local/license", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ licenseKey: "PPL1.foo.bar" }),
      }),
    );
    expect(r404Post.status).toBe(404);

    // 2. Enable local runtime & seed owner + staff
    process.env.PONELEPLAY_RUNTIME = "local";
    process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = "local";

    const db = getLocalDb();
    ensureDbSchemaReady(db);
    const setup = await setupInitialOwnerAndVenue(
      {
        venueName: "Bar API Lic",
        email: "owner@apilic.com",
        password: "password123",
      },
      db,
    );
    const staffRes = executeLocalRpc(
      db,
      "owner_create_staff",
      { p_venue_id: setup.venueId, p_name: "Mozo Api", p_pin: "123456" },
      { ownerId: setup.userId },
    );
    const staffId = (staffRes.data as { staffId: string }).staffId;

    const ownerToken = signSessionToken(
      createSessionPayload({
        userId: setup.userId,
        venueId: setup.venueId,
        role: "owner",
        email: setup.email,
      }),
    );
    const staffToken = signSessionToken(
      createSessionPayload({
        userId: staffId,
        venueId: setup.venueId,
        role: "staff",
        name: "Mozo Api",
      }),
    );
    const ownerCookie = `${LOCAL_SESSION_COOKIE_NAME}=${ownerToken}`;
    const staffCookie = `${LOCAL_SESSION_COOKIE_NAME}=${staffToken}`;

    // Unauthenticated GET -> 401; unauthenticated POST -> 401
    const unauthGet = await localLicenseGet(new NextRequest("http://localhost:3000/api/local/license"));
    expect(unauthGet.status).toBe(401);

    const unauthPost = await localLicensePost(
      new NextRequest("http://localhost:3000/api/local/license", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ licenseKey: "PPL1.a.b" }),
      }),
    );
    expect(unauthPost.status).toBe(401);

    // Staff can GET summary (200) but POST returns 403
    const staffGet = await localLicenseGet(
      new NextRequest("http://localhost:3000/api/local/license", {
        headers: { cookie: staffCookie },
      }),
    );
    expect(staffGet.status).toBe(200);
    const staffJson = (await staffGet.json()) as {
      ok: boolean;
      machineId: string;
      license: { plan: string; status: string; limits: { maxTvs: number; maxGuests: number } };
    };
    expect(staffJson.ok).toBe(true);
    expect(staffJson.machineId).toBe(getMachineId());
    expect(staffJson.license.plan).toBe("trial_7d");
    expect(staffJson.license.limits).toEqual({ maxTvs: 1, maxGuests: 15 });
    expect(staffJson.license).not.toHaveProperty("license_key");
    expect(staffJson.license).not.toHaveProperty("licenseKey");

    const staffPost = await localLicensePost(
      new NextRequest("http://localhost:3000/api/local/license", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: staffCookie },
        body: JSON.stringify({ licenseKey: "PPL1.a.b" }),
      }),
    );
    expect(staffPost.status).toBe(403);

    // Invalid signature via POST -> 400 INVALID_SIGNATURE
    const machineId = getMachineId();
    const validKey = signTestLicenseToken(
      {
        v: 1,
        licenseId: "lic-api-1",
        machineId,
        plan: "lifetime",
        issuedAt: Date.now(),
        expiresAt: null,
        limits: { maxTvs: 4, maxGuests: 250 },
      },
      privateKey,
    );
    const parts = validKey.split(".");
    const badKey = `${parts[0]}.${parts[1]}.${mutateB64UrlChar(parts[2], 5)}`;

    const badPost = await localLicensePost(
      new NextRequest("http://localhost:3000/api/local/license", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ licenseKey: badKey }),
      }),
    );
    expect(badPost.status).toBe(400);
    const badPostJson = (await badPost.json()) as { ok: boolean; code: string };
    expect(badPostJson.ok).toBe(false);
    expect(badPostJson.code).toBe("INVALID_SIGNATURE");

    // Valid key via owner POST -> 200 and persisted
    const okPost = await localLicensePost(
      new NextRequest("http://localhost:3000/api/local/license", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ licenseKey: validKey }),
      }),
    );
    expect(okPost.status).toBe(200);
    const okPostJson = (await okPost.json()) as {
      ok: boolean;
      machineId: string;
      license: { status: string; plan: string; limits: { maxTvs: number; maxGuests: number } };
    };
    expect(okPostJson.ok).toBe(true);
    expect(okPostJson.machineId).toBe(machineId);
    expect(okPostJson.license).toMatchObject({
      status: "active",
      plan: "lifetime",
      limits: { maxTvs: 4, maxGuests: 250 },
    });

    // When clock rollback is flagged, POST /api/local/license returns 403 and GET surfaces CLOCK_ROLLBACK_DETECTED
    db.prepare("UPDATE local_license_state SET clock_rollback_detected = 1 WHERE id = 1").run();
    const rollbackPost = await localLicensePost(
      new NextRequest("http://localhost:3000/api/local/license", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ licenseKey: validKey }),
      }),
    );
    expect(rollbackPost.status).toBe(403);
    expect((await rollbackPost.json()) as { code: string }).toMatchObject({
      ok: false,
      code: "CLOCK_ROLLBACK_DETECTED",
    });

    const rollbackGet = await localLicenseGet(
      new NextRequest("http://localhost:3000/api/local/license", {
        headers: { cookie: ownerCookie },
      }),
    );
    expect(rollbackGet.status).toBe(200);
    expect((await rollbackGet.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      machineId,
      license: {
        valid: false,
        status: "invalid",
        code: "CLOCK_ROLLBACK_DETECTED",
        clockRollbackDetected: true,
      },
    });
  });
});

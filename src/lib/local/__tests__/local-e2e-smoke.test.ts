// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { closeLocalDb, getLocalDb } from "../db/connection";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import {
  executeLocalRpc,
  registerLocalLicensePolicyHook,
  resetLocalLicensePolicyHook,
} from "../db/rpcs";
import { initializeTrialIfNeeded } from "../license/license-service";
import { getMachineId } from "../license/machine-id";
import {
  loginWithEmailPassword,
  setupInitialOwnerAndVenue,
} from "../auth/local-auth-service";
import { LOCAL_SESSION_COOKIE_NAME } from "../auth/session";
import { saveLocalMediaFile } from "../storage/media-store";
import { GET as audioGet } from "../../../app/api/audio/route";
import { GET as localBackupGet } from "../../../app/api/local/backup/route";
import { POST as localUploadPost } from "../../../app/api/local/upload/route";
import { POST as tvPairPost } from "../../../app/api/tv/pair/route";
import { uploadMp3Track } from "../../api/catalog";

const SQLITE_MAGIC_BYTES = Buffer.from("SQLite format 3\0", "ascii");

describe("Task 10: Integrated local server E2E smoke flow", () => {
  let tempDir: string;
  const originalFetch = globalThis.fetch;

  const savedEnv = {
    PONELEPLAY_RUNTIME: process.env.PONELEPLAY_RUNTIME,
    NEXT_PUBLIC_PONELEPLAY_RUNTIME: process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME,
    PONELEPLAY_DATA_DIR: process.env.PONELEPLAY_DATA_DIR,
    PONELEPLAY_SESSION_SECRET: process.env.PONELEPLAY_SESSION_SECRET,
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-e2e-smoke-"));
    process.env.PONELEPLAY_RUNTIME = "local";
    process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = "local";
    process.env.PONELEPLAY_DATA_DIR = tempDir;
    delete process.env.PONELEPLAY_SESSION_SECRET;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetLocalLicensePolicyHook();
    closeLocalDb();

    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("exercises Trial 7d -> Owner setup & login -> Open night -> TV pairing -> Guest join & vote -> Local MP3 Range 206 -> Hot SQLite backup", async () => {
    const db = getLocalDb();
    ensureDbSchemaReady(db);

    // 1. Initialize 7-day trial license + register runtime license policy hook
    const machineId = getMachineId();
    const trialStatus = initializeTrialIfNeeded(db, machineId);
    expect(trialStatus.valid).toBe(true);
    expect(trialStatus.status).toBe("trial");
    expect(trialStatus.plan).toBe("trial_7d");
    expect(trialStatus.maxTvs).toBe(1);
    expect(trialStatus.maxGuests).toBe(15);

    registerLocalLicensePolicyHook();

    // 2. Setup initial owner & venue + authenticate with email & password
    const setup = await setupInitialOwnerAndVenue(
      {
        venueName: "Bar Smoke E2E",
        email: "owner@smoke.local",
        password: "Password123!",
        venueType: "party",
      },
      db,
    );
    expect(setup.role).toBe("owner");
    expect(setup.slug).toBe("bar-smoke-e2e");

    const loginRes = await loginWithEmailPassword(
      "owner@smoke.local",
      "Password123!",
      db,
    );
    expect(loginRes.ok).toBe(true);
    if (!loginRes.ok) throw new Error("Expected owner login to succeed");
    const ownerCookie = `${LOCAL_SESSION_COOKIE_NAME}=${loginRes.token}`;

    // 3. Owner opens night
    const openNightRes = executeLocalRpc(
      db,
      "owner_open_night",
      { p_venue_id: setup.venueId },
      { ownerId: setup.userId },
    );
    expect(openNightRes.error).toBeNull();
    const openNightData = openNightRes.data as { nightId: string; status: string };
    expect(openNightData.status).toBe("open");
    expect(openNightData.nightId).toBeTruthy();

    // 4. Pair 1 TV (trial maxTvs = 1 succeeds, 2nd TV pairing is blocked)
    const reqPair1 = executeLocalRpc(db, "request_tv_pairing_code", {
      p_venue_slug: setup.slug,
      p_device_name: "TV Salon Principal",
    });
    expect(reqPair1.error).toBeNull();
    const pair1Data = reqPair1.data as { ok: boolean; code: string };
    expect(pair1Data.ok).toBe(true);
    expect(pair1Data.code).toMatch(/^\d{6}$/);

    const confirmPair1 = executeLocalRpc(
      db,
      "confirm_tv_pairing_code",
      {
        p_venue_slug: setup.slug,
        p_code: pair1Data.code,
      },
      { ownerId: setup.userId },
    );
    expect(confirmPair1.error).toBeNull();
    const confirmedTv = confirmPair1.data as {
      ok: boolean;
      deviceId: string;
      token: string;
    };
    expect(confirmedTv.ok).toBe(true);
    expect(confirmedTv.deviceId).toBeTruthy();

    // Verify 2nd TV pairing enforces trial limit (maxTvs = 1)
    const reqPair2 = executeLocalRpc(db, "request_tv_pairing_code", {
      p_venue_slug: setup.slug,
      p_device_name: "TV Secundaria",
    });
    const pair2Code = (reqPair2.data as { code: string }).code;
    const confirmPair2 = executeLocalRpc(
      db,
      "confirm_tv_pairing_code",
      {
        p_venue_slug: setup.slug,
        p_code: pair2Code,
      },
      { ownerId: setup.userId },
    );
    expect(confirmPair2.data).toBeNull();
    expect(confirmPair2.error?.code).toBe("LICENSE_LIMIT_TV");

    // 5. Guest 1 joins the open night
    const guest1Join = executeLocalRpc(
      db,
      "join_night",
      { p_venue_slug: setup.slug },
      { participantKey: "guest-e2e-1" },
    );
    expect(guest1Join.error).toBeNull();
    const guest1Data = guest1Join.data as {
      participantId: string;
      credits: number;
    };
    expect(guest1Data.participantId).toBeTruthy();
    expect(guest1Data.credits).toBeGreaterThan(0);

    // 6. Save real local MP3 bytes via saveLocalMediaFile
    const mediaTrackKey = "e2e-mp3-track-1";
    const mp3Payload = Buffer.alloc(256);
    Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "binary").copy(mp3Payload, 0);
    for (let i = 10; i < mp3Payload.length; i += 1) {
      mp3Payload[i] = (i * 17) & 0xff;
    }

    const savedMedia = await saveLocalMediaFile(mediaTrackKey, "mp3", mp3Payload);
    expect(savedMedia.storagePath).toBe(`tracks/${mediaTrackKey}.mp3`);
    expect(savedMedia.sizeBytes).toBe(256);

    // 7. Guest 1 proposes the uploaded track, Guest 2 joins & casts vote
    const proposeRes = executeLocalRpc(
      db,
      "propose_track",
      {
        p_venue_slug: setup.slug,
        p_track: {
          title: "Cumbia Local Smoke",
          artist: "Los E2E",
          source: "upload",
          storagePath: savedMedia.storagePath,
          durationSeconds: 195,
          guestName: "Invitado Uno",
        },
      },
      { participantKey: "guest-e2e-1" },
    );
    expect(proposeRes.error).toBeNull();
    const proposed = proposeRes.data as {
      itemId: string;
      trackId: string;
      voteCount: number;
      status: string;
    };
    expect(proposed.itemId).toBeTruthy();
    expect(proposed.trackId).toBeTruthy();
    expect(proposed.voteCount).toBe(1);

    const guest2Join = executeLocalRpc(
      db,
      "join_night",
      { p_venue_slug: setup.slug },
      { participantKey: "guest-e2e-2" },
    );
    expect(guest2Join.error).toBeNull();

    const voteRes = executeLocalRpc(
      db,
      "cast_vote",
      {
        p_venue_slug: setup.slug,
        p_queue_item_id: proposed.itemId,
      },
      { participantKey: "guest-e2e-2" },
    );
    expect(voteRes.error).toBeNull();
    const voteData = voteRes.data as { ok: boolean; voteCount: number };
    expect(voteData.ok).toBe(true);
    expect(voteData.voteCount).toBe(2);

    // 8. Stream uploaded local MP3 via GET /api/audio?trackId=... with Range: bytes=0-63
    const audioReq = new NextRequest(
      `http://localhost:3000/api/audio?trackId=${encodeURIComponent(proposed.trackId)}`,
      {
        headers: {
          range: "bytes=0-63",
        },
      },
    );
    const audioRes = await audioGet(audioReq);
    expect(audioRes.status).toBe(206);
    expect(audioRes.headers.get("Content-Range")).toBe("bytes 0-63/256");
    expect(audioRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(audioRes.headers.get("Content-Type")).toBe("audio/mpeg");

    const streamedBytes = Buffer.from(await audioRes.arrayBuffer());
    expect(streamedBytes.byteLength).toBe(64);
    expect(streamedBytes.equals(mp3Payload.subarray(0, 64))).toBe(true);

    // 9. Export hot SQLite backup via GET /api/local/backup with owner cookie
    const backupReq = new NextRequest("http://localhost:3000/api/local/backup", {
      headers: {
        cookie: ownerCookie,
      },
    });
    const backupRes = await localBackupGet(backupReq);
    expect(backupRes.status).toBe(200);
    const backupBuffer = Buffer.from(await backupRes.arrayBuffer());
    expect(backupBuffer.subarray(0, 16).equals(SQLITE_MAGIC_BYTES)).toBe(true);

    // Verify exported backup is a valid, consistent SQLite DB containing our E2E rows
    const verifyBackupPath = path.join(tempDir, "verified-backup.sqlite");
    fs.writeFileSync(verifyBackupPath, backupBuffer);
    const backupDb = new DatabaseSync(verifyBackupPath, { readOnly: true });
    try {
      const venueRow = backupDb
        .prepare("SELECT slug FROM venues WHERE id = ?")
        .get(setup.venueId) as { slug: string } | undefined;
      expect(venueRow?.slug).toBe("bar-smoke-e2e");

      const queueRow = backupDb
        .prepare("SELECT vote_count FROM queue_items WHERE id = ?")
        .get(proposed.itemId) as { vote_count: number } | undefined;
      expect(queueRow?.vote_count).toBe(2);

      const tvRow = backupDb
        .prepare("SELECT id FROM player_devices WHERE id = ?")
        .get(confirmedTv.deviceId) as { id: string } | undefined;
      expect(tvRow?.id).toBe(confirmedTv.deviceId);
    } finally {
      backupDb.close();
    }

    // 10. Confirm uploadMp3Track end-to-end via browser-adapter -> /api/local/upload -> /api/audio
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const absUrl = urlStr.startsWith("http") ? urlStr : `http://localhost:3000${urlStr}`;
      const headers = new Headers(init?.headers);
      headers.set("cookie", ownerCookie);
      const nextReq = new NextRequest(absUrl, {
        method: init?.method || "GET",
        headers,
        body: init?.body,
      });
      if (absUrl.includes("/api/local/upload")) {
        return localUploadPost(nextReq);
      }
      if (absUrl.includes("/api/local/query")) {
        const { POST: localQueryPost } = await import("../../../app/api/local/query/route");
        return localQueryPost(nextReq);
      }
      if (absUrl.includes("/api/tv/pair")) {
        return tvPairPost(nextReq);
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const uploadedFile = new File([mp3Payload], "cumbia-smoke.mp3", { type: "audio/mpeg" });
    const uploadedTrack = await uploadMp3Track(setup.venueId, uploadedFile, {
      title: "Subida E2E",
      artist: "Banda Local",
      durationSeconds: 180,
    });
    expect(uploadedTrack.storagePath).toMatch(/^tracks\/.+\.mp3$/);

    const uploadedAudioRes = await audioGet(
      new NextRequest(
        `http://localhost:3000/api/audio?trackId=${encodeURIComponent(uploadedTrack.id)}`,
        { headers: { range: "bytes=0-15" } },
      ),
    );
    expect(uploadedAudioRes.status).toBe(206);
    expect(Buffer.from(await uploadedAudioRes.arrayBuffer()).equals(mp3Payload.subarray(0, 16))).toBe(true);
  });
});

// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeLocalDb, getLocalDb } from "../db/connection";
import { ensureLocalSchema } from "../db/schema";
import { ensureRpcSchema } from "../db/rpc-schema";
import { createLocalQueryClient } from "../db/query-builder";
import {
  executeLocalRpc,
  REGISTERED_SPEC_RPCS,
  resetLocalLicensePolicyHook,
  setLocalLicensePolicyHook,
} from "../db/rpcs";
import { createLocalAdminClient } from "../db/admin-adapter";
import { nightStateSchema } from "../../api/contracts";

const EXPECTED_30_SPEC_RPCS = [
  "get_night_state",
  "join_night",
  "redeem_code",
  "propose_track",
  "cast_vote",
  "cast_party_turbo_vote",
  "owner_generate_code",
  "get_code_history",
  "increment_code_prints",
  "owner_create_staff",
  "owner_list_staff",
  "owner_reset_staff_pin",
  "owner_open_night",
  "owner_close_night",
  "owner_night_summary",
  "owner_queue_action",
  "owner_delete_track",
  "resolve_voting_round",
  "get_playback_state",
  "send_playback_command",
  "player_state",
  "player_event",
  "request_tv_pairing_code",
  "check_tv_pairing_status",
  "confirm_tv_pairing_code",
  "owner_pair_player",
  "list_venue_player_devices",
  "owner_revoke_player",
  "update_party_settings",
  "reset_party_guest_votes",
] as const;

describe("local SQLite query builder, 30 transactional RPCs and admin adapter", () => {
  let tempDir: string;
  const originalRuntime = process.env.PONELEPLAY_RUNTIME;
  const originalDataDir = process.env.PONELEPLAY_DATA_DIR;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-t2-"));
    process.env.PONELEPLAY_RUNTIME = "local";
    process.env.PONELEPLAY_DATA_DIR = tempDir;
    resetLocalLicensePolicyHook();
  });

  afterEach(() => {
    resetLocalLicensePolicyHook();
    closeLocalDb();
    if (originalRuntime === undefined) {
      delete process.env.PONELEPLAY_RUNTIME;
    } else {
      process.env.PONELEPLAY_RUNTIME = originalRuntime;
    }
    if (originalDataDir === undefined) {
      delete process.env.PONELEPLAY_DATA_DIR;
    } else {
      process.env.PONELEPLAY_DATA_DIR = originalDataDir;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedVenue(db: DatabaseSync, slug = "billar-aurora"): { venueId: string; ownerId: string } {
    ensureRpcSchema(db);
    const venueId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO venues (id, owner_id, name, slug, accent_color, join_message) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(venueId, ownerId, "Billar Aurora", slug, "#FFB703", "Bienvenidos");
    db.prepare("INSERT OR IGNORE INTO venue_settings (venue_id) VALUES (?)").run(venueId);
    return { venueId, ownerId };
  }

  it("ensureRpcSchema(db) creates auxiliary RPC tables idempotently without breaking ensureLocalSchema 17-table contract", () => {
    const db = getLocalDb();
    ensureLocalSchema(db);

    const beforeRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(beforeRows).toHaveLength(17);

    ensureRpcSchema(db);
    expect(() => ensureRpcSchema(db)).not.toThrow();

    const afterRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = afterRows.map((r) => r.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "participants",
        "vote_codes",
        "staff_members",
        "credit_transactions",
        "staff_actions",
      ]),
    );

    const migrations = db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number }>;
    expect(migrations.map((m) => m.version)).toEqual([1, 2]);
  });

  it("query-builder supports filters, ordering, ranges, JSON/boolean serialization, upsert, relations and SQL-injection rejection", async () => {
    const db = getLocalDb();
    ensureRpcSchema(db);
    const client = createLocalQueryClient(db);

    // 1. insert().select().single() with auto UUID id
    const ownerId = crypto.randomUUID();
    const { data: venue, error: venueErr } = await client
      .from("venues")
      .insert({
        owner_id: ownerId,
        name: "Bar Query Test",
        slug: "bar-query",
        accent_color: "#FF00AA",
      })
      .select()
      .single();

    expect(venueErr).toBeNull();
    expect(venue).toBeTruthy();
    const venueId = (venue as { id: string }).id;
    expect(venueId).toMatch(/^[0-9a-f-]{36}$/i);

    // 2. Boolean and JSON serialization on venue_settings
    const { error: settingsUpsertErr } = await client.from("venue_settings").upsert(
      {
        venue_id: venueId,
        explicit_filter_enabled: false,
        explicit_keywords: ["palabra1", "palabra2"],
        max_song_duration_seconds: 300,
        proposals_enabled: true,
      },
      { onConflict: "venue_id" },
    );
    expect(settingsUpsertErr).toBeNull();

    const { data: settingsRow, error: settingsErr } = await client
      .from("venue_settings")
      .select("*")
      .eq("venue_id", venueId)
      .single();

    expect(settingsErr).toBeNull();
    expect((settingsRow as Record<string, unknown>).explicit_filter_enabled).toBe(false);
    expect((settingsRow as Record<string, unknown>).proposals_enabled).toBe(true);
    expect((settingsRow as Record<string, unknown>).explicit_keywords).toEqual([
      "palabra1",
      "palabra2",
    ]);

    // 3. Insert tracks & test eq, neq, in, is(null), gte, lte, ilike, order, limit, range, maybeSingle
    const { data: t1 } = await client
      .from("tracks")
      .insert({
        venue_id: venueId,
        source: "youtube",
        title: "Soda Stereo - De Musica Ligera",
        artist: "Soda Stereo",
        duration_seconds: 215,
        youtube_video_id: "vid1",
        is_explicit: false,
        dedupe_key: "yt:vid1",
      })
      .select()
      .single();
    const { data: t2 } = await client
      .from("tracks")
      .insert({
        venue_id: venueId,
        source: "youtube",
        title: "Los Redondos - Jijiji",
        artist: "Patricio Rey",
        duration_seconds: 340,
        youtube_video_id: "vid2",
        is_explicit: true,
        dedupe_key: "yt:vid2",
      })
      .select()
      .single();
    const { data: t3 } = await client
      .from("tracks")
      .insert({
        venue_id: venueId,
        source: "upload",
        title: "Cumbia Mix",
        artist: "DJ Local",
        duration_seconds: 180,
        storage_path: `${venueId}/mix.mp3`,
        is_explicit: false,
        dedupe_key: "file:mix",
      })
      .select()
      .single();

    const track1 = t1 as { id: string };
    const track2 = t2 as { id: string };
    const track3 = t3 as { id: string };

    // Boolean readback
    expect((t2 as Record<string, unknown>).is_explicit).toBe(true);
    expect((t1 as Record<string, unknown>).is_explicit).toBe(false);

    // ilike + is(null) + neq
    const { data: ilikeRows } = await client
      .from("tracks")
      .select("id, title, is_explicit")
      .eq("venue_id", venueId)
      .is("storage_path", null)
      .neq("youtube_video_id", "vid2")
      .ilike("title", "%MUSICA%");

    expect(ilikeRows).toHaveLength(1);
    expect((ilikeRows as Array<{ id: string }>)[0].id).toBe(track1.id);

    // in + gte + lte + order + range + limit
    const { data: rangeRows } = await client
      .from("tracks")
      .select("id, duration_seconds")
      .in("id", [track1.id, track2.id, track3.id])
      .gte("duration_seconds", 180)
      .lte("duration_seconds", 340)
      .order("duration_seconds", { ascending: false })
      .range(0, 1);

    expect(rangeRows).toHaveLength(2);
    expect((rangeRows as Array<{ id: string }>)[0].id).toBe(track2.id);
    expect((rangeRows as Array<{ id: string }>)[1].id).toBe(track1.id);

    // Empty in([]) returns [] without SQL error
    const { data: emptyIn, error: emptyInErr } = await client
      .from("tracks")
      .select("id")
      .in("id", []);
    expect(emptyInErr).toBeNull();
    expect(emptyIn).toEqual([]);

    // gt, lt, or, count: "exact" + head: true
    const { data: gtLtRows, error: gtLtErr } = await client
      .from("tracks")
      .select("id")
      .eq("venue_id", venueId)
      .gt("duration_seconds", 180)
      .lt("duration_seconds", 340);
    expect(gtLtErr).toBeNull();
    expect(gtLtRows).toHaveLength(1);
    expect((gtLtRows as Array<{ id: string }>)[0].id).toBe(track1.id);

    const { data: orRows, error: orErr } = await client
      .from("tracks")
      .select("id")
      .eq("venue_id", venueId)
      .or("youtube_video_id.eq.vid1,youtube_video_id.eq.vid2");
    expect(orErr).toBeNull();
    expect(orRows).toHaveLength(2);

    // .not(col, "in", "(...)") supports PostgREST string list syntax as well as arrays
    const { data: notInStrRows, error: notInStrErr } = await client
      .from("tracks")
      .select("id")
      .eq("venue_id", venueId)
      .not("youtube_video_id", "in", "(vid1,vid2)");
    expect(notInStrErr).toBeNull();
    expect(notInStrRows).toHaveLength(1);
    expect((notInStrRows as Array<{ id: string }>)[0].id).toBe(track3.id);

    const { data: headData, count: exactCount, error: countErr } = await client
      .from("tracks")
      .select("id", { count: "exact", head: true })
      .eq("venue_id", venueId);
    expect(countErr).toBeNull();
    expect(headData).toBeNull();
    expect(exactCount).toBe(3);

    // single() throws PGRST116 when 0 or >1 rows match
    const { error: singleZeroErr } = await client
      .from("tracks")
      .select("id")
      .eq("id", "does-not-exist")
      .single();
    expect(singleZeroErr?.code).toBe("PGRST116");

    const { error: singleMultiErr } = await client
      .from("tracks")
      .select("id")
      .eq("venue_id", venueId)
      .single();
    expect(singleMultiErr?.code).toBe("PGRST116");

    // maybeSingle returns null on 0 rows
    const { data: missingTrack, error: missingErr } = await client
      .from("tracks")
      .select("id")
      .eq("id", "does-not-exist")
      .maybeSingle();
    expect(missingErr).toBeNull();
    expect(missingTrack).toBeNull();

    // Upsert with composite onConflict ("venue_id,name") on venue_playlists
    const { data: plUp1, error: plUpErr1 } = await client
      .from("venue_playlists")
      .upsert(
        {
          venue_id: venueId,
          name: "__party_config__",
          description: JSON.stringify({ venueType: "party" }),
          is_active: false,
        },
        { onConflict: "venue_id,name" },
      )
      .select()
      .single();
    expect(plUpErr1).toBeNull();
    const firstPlId = (plUp1 as { id: string }).id;

    const { data: plUp2, error: plUpErr2 } = await client
      .from("venue_playlists")
      .upsert(
        {
          id: undefined,
          venue_id: venueId,
          name: "__party_config__",
          description: JSON.stringify({ venueType: "party", minVotesToQueue: 2 }),
          is_active: false,
        },
        { onConflict: "venue_id,name" },
      )
      .select()
      .single();
    expect(plUpErr2).toBeNull();
    expect((plUp2 as { id: string }).id).toBe(firstPlId);

    // Relation select("*, tracks(*)") and select("*, playlist_tracks(count)")
    await client.from("fallback_tracks").insert({
      venue_id: venueId,
      track_id: track1.id,
      position: 0,
    });
    const { data: fbWithTrack, error: fbRelErr } = await client
      .from("fallback_tracks")
      .select("*, tracks(*)")
      .eq("venue_id", venueId)
      .order("position", { ascending: true });

    expect(fbRelErr).toBeNull();
    expect(fbWithTrack).toHaveLength(1);
    const fbRow = (fbWithTrack as Array<Record<string, unknown>>)[0];
    expect((fbRow.tracks as Record<string, unknown>).title).toBe("Soda Stereo - De Musica Ligera");

    const { data: userPlaylist } = await client
      .from("venue_playlists")
      .insert({
        venue_id: venueId,
        name: "Rock Nacional",
        is_active: true,
      })
      .select()
      .single();
    const plId = (userPlaylist as { id: string }).id;
    await client.from("playlist_tracks").insert([
      { playlist_id: plId, track_id: track1.id, position: 0 },
      { playlist_id: plId, track_id: track2.id, position: 1 },
    ]);

    const { data: plWithCounts, error: plCountErr } = await client
      .from("venue_playlists")
      .select("*, playlist_tracks(count)")
      .eq("id", plId)
      .single();
    expect(plCountErr).toBeNull();
    expect((plWithCounts as { is_active: boolean }).is_active).toBe(true);
    expect((plWithCounts as { playlist_tracks: Array<{ count: number }> }).playlist_tracks).toEqual([
      { count: 2 },
    ]);

    // Upserting with id: undefined on ("venue_id,name") preserves PK and child playlist_tracks FK
    const { data: upsertedUserPl, error: upsertedUserPlErr } = await client
      .from("venue_playlists")
      .upsert(
        {
          id: undefined,
          venue_id: venueId,
          name: "Rock Nacional",
          description: "Actualizada sin cambiar PK",
          is_active: true,
        },
        { onConflict: "venue_id,name" },
      )
      .select("id, playlist_tracks(count)")
      .single();
    expect(upsertedUserPlErr).toBeNull();
    expect((upsertedUserPl as { id: string }).id).toBe(plId);
    expect(
      (upsertedUserPl as { playlist_tracks: Array<{ count: number }> }).playlist_tracks,
    ).toEqual([{ count: 2 }]);

    // Update & Delete
    const { data: updatedTrack } = await client
      .from("tracks")
      .update({ status: "archived" })
      .eq("id", track3.id)
      .select("status")
      .single();
    expect((updatedTrack as { status: string }).status).toBe("archived");

    const { error: delErr } = await client.from("tracks").delete().eq("id", track3.id);
    expect(delErr).toBeNull();

    // SQL injection attempts blocked strictly
    const { error: badTableErr } = await client
      .from("tracks; DROP TABLE venues;--")
      .select("*");
    expect(badTableErr).toBeTruthy();

    const { error: badColErr } = await client
      .from("tracks")
      .select("*")
      .eq("title = '' OR 1=1;--", "x");
    expect(badColErr).toBeTruthy();
  });

  it("registers all 30 spec RPC names 1:1 and rejects unknown RPCs with UNKNOWN_RPC", () => {
    const db = getLocalDb();
    ensureRpcSchema(db);

    const expectedSet = new Set<string>(EXPECTED_30_SPEC_RPCS);
    expect(REGISTERED_SPEC_RPCS).toBeInstanceOf(Set);
    expect(REGISTERED_SPEC_RPCS.size).toBe(30);
    expect(REGISTERED_SPEC_RPCS).toEqual(expectedSet);

    const unknownRes = executeLocalRpc(db, "non_existent_rpc_xyz", {});
    expect(unknownRes.data).toBeNull();
    expect(unknownRes.error?.code).toBe("UNKNOWN_RPC");

    for (const name of EXPECTED_30_SPEC_RPCS) {
      const res = executeLocalRpc(db, name, {});
      expect(res.error?.code).not.toBe("UNKNOWN_RPC");
    }
  });

  it("runs the full local night lifecycle with transactional integrity (zero duplicate votes) across RPCs", () => {
    const db = getLocalDb();
    const { venueId } = seedVenue(db, "mi-bar");

    // 0. Closed night state matches Zod schema before opening
    const closedState = executeLocalRpc(db, "get_night_state", { p_venue_slug: "mi-bar" });
    expect(closedState.error).toBeNull();
    expect(nightStateSchema.parse(closedState.data).night).toBeNull();

    // 1. owner_open_night creates night_sessions + venue_playback_state
    const openRes = executeLocalRpc(db, "owner_open_night", { p_venue_slug: "mi-bar" });
    expect(openRes.error).toBeNull();
    const openData = openRes.data as { nightId: string; status: string };
    expect(openData.status).toBe("open");
    expect(openData.nightId).toBeTruthy();

    const pbRow = db
      .prepare("SELECT venue_id, volume, is_paused FROM venue_playback_state WHERE venue_id = ?")
      .get(venueId) as { venue_id: string; volume: number; is_paused: number } | undefined;
    expect(pbRow).toEqual({ venue_id: venueId, volume: 85, is_paused: 0 });

    // 2. owner_generate_code + increment_code_prints + get_code_history
    const genRes = executeLocalRpc(db, "owner_generate_code", { p_credits: 5 });
    expect(genRes.error).toBeNull();
    const codeObj = genRes.data as { id: string; code: string; credits: number; status: string };
    expect(codeObj.code).toHaveLength(8);
    expect(codeObj.credits).toBe(5);
    expect(codeObj.status).toBe("active");

    const printRes = executeLocalRpc(db, "increment_code_prints", { p_code_id: codeObj.id });
    expect(printRes.error).toBeNull();

    const historyRes = executeLocalRpc(db, "get_code_history", {});
    expect(historyRes.error).toBeNull();
    const historyList = historyRes.data as Array<{ id: string; printedCount: number }>;
    expect(historyList).toHaveLength(1);
    expect(historyList[0].printedCount).toBe(1);

    // 3. join_night & redeem_code for 2 guests
    const join1 = executeLocalRpc(db, "join_night", {
      p_venue_slug: "mi-bar",
      p_participant_key: "guest-1",
    });
    expect(join1.error).toBeNull();
    expect((join1.data as { credits: number }).credits).toBe(0);

    const join2 = executeLocalRpc(db, "join_night", {
      p_venue_slug: "mi-bar",
      p_participant_key: "guest-2",
    });
    expect(join2.error).toBeNull();

    const redeem1 = executeLocalRpc(db, "redeem_code", {
      p_code: codeObj.code,
      p_participant_key: "guest-1",
    });
    expect(redeem1.error).toBeNull();
    expect(redeem1.data).toEqual({
      ok: true,
      code: codeObj.code,
      credits: 5,
      balance: 5,
    });

    // Redeeming already-used code fails gracefully
    const redeemDup = executeLocalRpc(db, "redeem_code", {
      p_code: codeObj.code,
      p_participant_key: "guest-2",
    });
    expect(redeemDup.data).toEqual({ ok: false, error: "used" });

    // Generate another code for guest-2
    const genRes2 = executeLocalRpc(db, "owner_generate_code", { p_credits: 4 });
    const code2 = (genRes2.data as { code: string }).code;
    executeLocalRpc(db, "redeem_code", { p_code: code2, p_participant_key: "guest-2" });

    // 4. propose_track -> starts as 'proposed' with 1 initial vote in bar mode
    const propRes = executeLocalRpc(db, "propose_track", {
      p_participant_key: "guest-1",
      p_track: {
        title: "Persiana Americana",
        artist: "Soda Stereo",
        durationSeconds: 290,
        youtubeVideoId: "persiana123",
      },
    });
    expect(propRes.error).toBeNull();
    const proposed = propRes.data as {
      itemId: string;
      trackId: string;
      voteCount: number;
      status: string;
    };
    expect(proposed.voteCount).toBe(1);
    expect(proposed.status).toBe("proposed");

    // 5. cast_vote + Review Focus #1: anti-duplicate vote inside BEGIN IMMEDIATE
    const voteOk = executeLocalRpc(db, "cast_vote", {
      p_queue_item_id: proposed.itemId,
      p_participant_key: "guest-2",
    });
    expect(voteOk.error).toBeNull();
    expect(voteOk.data).toMatchObject({ ok: true, voteCount: 2, balance: 3 });

    const voteDup = executeLocalRpc(db, "cast_vote", {
      p_queue_item_id: proposed.itemId,
      p_participant_key: "guest-2",
    });
    expect(voteDup.error).toBeNull();
    expect(voteDup.data).toEqual({ ok: false, error: "duplicate" });

    const voteCountInDb = db
      .prepare("SELECT vote_count FROM queue_items WHERE id = ?")
      .get(proposed.itemId) as { vote_count: number };
    expect(voteCountInDb.vote_count).toBe(2);

    // 6. cast_party_turbo_vote rejects bar mode, then promotes (+3 -> 5 -> queued) in hybrid_turbo
    const turboBarErr = executeLocalRpc(db, "cast_party_turbo_vote", {
      p_queue_item_id: proposed.itemId,
      p_participant_key: "guest-1",
    });
    expect(turboBarErr.data).toEqual({ ok: false, error: "turbo_not_enabled" });

    executeLocalRpc(db, "update_party_settings", {
      p_venue_slug: "mi-bar",
      p_patch: {
        venueType: "party",
        partyMode: "hybrid_turbo",
        minVotesToQueue: 5,
      },
    });
    const turboRes = executeLocalRpc(db, "cast_party_turbo_vote", {
      p_queue_item_id: proposed.itemId,
      p_participant_key: "guest-1",
    });
    expect(turboRes.error).toBeNull();
    expect(turboRes.data).toEqual({
      itemId: proposed.itemId,
      voteCount: 5,
      status: "queued",
      promotedToQueue: true,
    });
    executeLocalRpc(db, "update_party_settings", {
      p_venue_slug: "mi-bar",
      p_patch: {
        venueType: "bar",
        partyMode: "democratic",
      },
    });

    // 7. Propose another track by guest-2 and force-resolve voting round
    const prop2Res = executeLocalRpc(db, "propose_track", {
      p_participant_key: "guest-2",
      p_track: {
        title: "La Bifurcada",
        artist: "Memphis",
        durationSeconds: 240,
        youtubeVideoId: "memphis999",
      },
    });
    const prop2 = prop2Res.data as { itemId: string };

    const notYetRes = executeLocalRpc(db, "resolve_voting_round", {
      p_venue_slug: "mi-bar",
      p_force: false,
    });
    expect(notYetRes.data).toMatchObject({ ok: true, resolved: false });

    const forceRoundRes = executeLocalRpc(db, "resolve_voting_round", {
      p_venue_slug: "mi-bar",
      p_force: true,
    });
    expect(forceRoundRes.data).toMatchObject({
      ok: true,
      resolved: true,
      promoted: true,
      promotedItem: { id: prop2.itemId, title: "La Bifurcada" },
    });

    // 8. Party settings & reset guest votes
    const partyUpdateRes = executeLocalRpc(db, "update_party_settings", {
      p_venue_slug: "mi-bar",
      p_patch: {
        venueType: "party",
        partyMode: "democratic",
        votesPerGuest: 7,
        minVotesToQueue: 1,
      },
    });
    expect(partyUpdateRes.data).toMatchObject({
      ok: true,
      partyConfig: {
        venueType: "party",
        partyMode: "democratic",
        votesPerGuest: 7,
        minVotesToQueue: 1,
      },
    });

    const resetVotesRes = executeLocalRpc(db, "reset_party_guest_votes", {
      p_venue_slug: "mi-bar",
    });
    expect(resetVotesRes.data).toEqual({ ok: true, creditsResetTo: 7 });

    // 9. get_night_state validates against Zod nightStateSchema
    const nightStateRes = executeLocalRpc(db, "get_night_state", {
      p_venue_slug: "mi-bar",
      p_participant_key: "guest-1",
    });
    expect(nightStateRes.error).toBeNull();
    const parsedNightState = nightStateSchema.parse(nightStateRes.data);
    expect(parsedNightState.queue.length).toBeGreaterThanOrEqual(2);
    expect(parsedNightState.me?.credits).toBe(7);

    // 10. Playback commands & get_playback_state
    const cmdRes = executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "mi-bar",
      p_command: "set_volume",
      p_payload: { volume: 65 },
    });
    expect(cmdRes.data).toMatchObject({ ok: true, volume: 65, isMuted: false });

    const playNowRes = executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "mi-bar",
      p_command: "play_now",
      p_payload: {
        track: {
          title: "Tema Cabina",
          artist: "DJ",
          youtubeVideoId: "djcabina1",
          durationSeconds: 200,
        },
      },
    });
    expect(playNowRes.data).toMatchObject({ ok: true, isPaused: false });

    const pbStateRes = executeLocalRpc(db, "get_playback_state", { p_venue_slug: "mi-bar" });
    expect(pbStateRes.data).toMatchObject({ ok: true, volume: 65 });

    // 11. owner_queue_action (veto / skip)
    const vetoRes = executeLocalRpc(db, "owner_queue_action", {
      p_item_id: prop2.itemId,
      p_action: "veto",
    });
    expect(vetoRes.data).toEqual({ ok: true });

    // 12. TV pairing + player_state + player_event + revoke
    const reqTv = executeLocalRpc(db, "request_tv_pairing_code", {
      p_venue_slug: "mi-bar",
      p_device_name: "TV Principal",
    });
    const tvCode = (reqTv.data as { code: string }).code;
    expect(tvCode).toMatch(/^\d{6}$/);

    const statusPending = executeLocalRpc(db, "check_tv_pairing_status", {
      p_venue_slug: "mi-bar",
      p_code: tvCode,
    });
    expect(statusPending.data).toEqual({ ok: true, paired: false });

    const confirmTv = executeLocalRpc(db, "confirm_tv_pairing_code", {
      p_venue_slug: "mi-bar",
      p_code: tvCode,
      p_device_name: "TV Barra",
    });
    expect(confirmTv.data).toMatchObject({ ok: true, name: "TV Barra" });
    const tvToken = (confirmTv.data as { token: string; deviceId: string }).token;
    const tvDeviceId = (confirmTv.data as { deviceId: string }).deviceId;

    const statusPaired = executeLocalRpc(db, "check_tv_pairing_status", {
      p_venue_slug: "mi-bar",
      p_code: tvCode,
    });
    expect(statusPaired.data).toMatchObject({ ok: true, paired: true, token: tvToken });

    const pairDirect = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "PC Cabina",
    });
    expect(pairDirect.data).toMatchObject({ ok: true, name: "PC Cabina" });
    const directDeviceId = (pairDirect.data as { deviceId: string }).deviceId;

    const devicesRes = executeLocalRpc(db, "list_venue_player_devices", {
      p_venue_slug: "mi-bar",
    });
    expect((devicesRes.data as { devices: unknown[] }).devices).toHaveLength(2);

    const playerStateRes = executeLocalRpc(db, "player_state", { p_token: tvToken });
    expect(playerStateRes.data).toMatchObject({
      ok: true,
      deviceId: tvDeviceId,
      nightStatus: "active",
    });

    const playerEvtStarted = executeLocalRpc(db, "player_event", {
      p_token: tvToken,
      p_action: "started",
      p_item_id: proposed.itemId,
    });
    expect(playerEvtStarted.data).toEqual({ ok: true });

    const playerEvtFinished = executeLocalRpc(db, "player_event", {
      p_token: tvToken,
      p_action: "finished",
      p_item_id: proposed.itemId,
    });
    expect(playerEvtFinished.data).toEqual({ ok: true });

    const revokeRes = executeLocalRpc(db, "owner_revoke_player", {
      p_device_id: directDeviceId,
    });
    expect(revokeRes.data).toEqual({ ok: true });

    // 13. Staff CRUD (pin_hash never exposed)
    const createStaff = executeLocalRpc(db, "owner_create_staff", {
      p_venue_id: venueId,
      p_name: "Mozo Juan",
      p_pin: "123456",
    });
    expect(createStaff.data).toMatchObject({ ok: true });
    const staffId = (createStaff.data as { staffId: string }).staffId;

    const listStaff = executeLocalRpc(db, "owner_list_staff", { p_venue_id: venueId });
    const staffRows = listStaff.data as Array<Record<string, unknown>>;
    expect(staffRows).toHaveLength(1);
    expect(staffRows[0].name).toBe("Mozo Juan");
    expect(staffRows[0]).not.toHaveProperty("pin_hash");

    const resetPin = executeLocalRpc(db, "owner_reset_staff_pin", {
      p_staff_id: staffId,
      p_pin: "654321",
    });
    expect(resetPin.data).toEqual({ ok: true });

    const toggleStaff = executeLocalRpc(db, "owner_toggle_staff_active", {
      p_staff_id: staffId,
      p_active: false,
    });
    expect(toggleStaff.data).toEqual({ ok: true });

    // Compatibility RPCs: update_tv_device_display & owner_reorder_fallback
    const updDisplay = executeLocalRpc(db, "update_tv_device_display", {
      p_venue_slug: "mi-bar",
      p_device_id: tvDeviceId,
      p_display_config: { theme: "gold", scale: "large" },
    });
    expect(updDisplay.data).toMatchObject({ ok: true });

    const fbTrackId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO tracks (id, venue_id, source, title, artist, youtube_video_id, dedupe_key) VALUES (?, ?, 'youtube', 'Fallback 1', 'Artist', 'fb123', 'yt:fb123')",
    ).run(fbTrackId, venueId);
    const reorderFb = executeLocalRpc(db, "owner_reorder_fallback", {
      p_venue_id: venueId,
      p_track_ids: [fbTrackId],
    });
    expect(reorderFb.data).toEqual({ ok: true });

    // 14. owner_night_summary + owner_delete_track + owner_close_night
    const summaryRes = executeLocalRpc(db, "owner_night_summary", { p_venue_id: venueId });
    expect(summaryRes.data).toMatchObject({
      votesCount: 3, // prop1 + cast_vote + prop2
      creditsIssued: 9,
      creditsSpent: 1,
      codesGenerated: 2,
      codesRedeemed: 2,
    });

    const delTrackRes = executeLocalRpc(db, "owner_delete_track", {
      p_track_id: proposed.trackId,
    });
    expect(delTrackRes.data).toEqual({ ok: true });

    const closeRes = executeLocalRpc(db, "owner_close_night", { p_venue_slug: "mi-bar" });
    expect(closeRes.data).toEqual({ nightId: openData.nightId, status: "closed" });

    // Reopening a new night after closing succeeds cleanly
    const reopenRes = executeLocalRpc(db, "owner_open_night", { p_venue_slug: "mi-bar" });
    expect(reopenRes.error).toBeNull();
    expect((reopenRes.data as { status: string }).status).toBe("open");
  });

  it("supports pluggable license policy hooks and createLocalAdminClient() with local track-audio storage", async () => {
    const db = getLocalDb();
    const { venueId } = seedVenue(db, "lic-bar");
    executeLocalRpc(db, "owner_open_night", { p_venue_slug: "lic-bar" });

    // Hook enforces TV limit and guest limit cleanly without circular imports
    setLocalLicensePolicyHook({
      assertCanPairPlayer(hookDb, targetVenueId) {
        const row = hookDb
          .prepare("SELECT count(*) AS c FROM player_devices WHERE venue_id = ? AND revoked_at IS NULL")
          .get(targetVenueId) as { c: number };
        if (row.c >= 1) {
          throw new Error("LICENSE_LIMIT_TV");
        }
      },
      assertCanJoinGuest(hookDb, nightSessionId, participantKey) {
        const exists = hookDb
          .prepare("SELECT id FROM participants WHERE night_session_id = ? AND auth_user_id = ?")
          .get(nightSessionId, participantKey);
        if (exists) return;
        const row = hookDb
          .prepare("SELECT count(*) AS c FROM participants WHERE night_session_id = ?")
          .get(nightSessionId) as { c: number };
        if (row.c >= 1) {
          throw new Error("LICENSE_LIMIT_GUESTS");
        }
      },
    });

    const tv1 = executeLocalRpc(db, "owner_pair_player", { p_venue_id: venueId, p_name: "TV 1" });
    expect(tv1.error).toBeNull();
    const tv2 = executeLocalRpc(db, "owner_pair_player", { p_venue_id: venueId, p_name: "TV 2" });
    expect(tv2.error?.message).toBe("LICENSE_LIMIT_TV");

    const g1 = executeLocalRpc(db, "join_night", {
      p_venue_slug: "lic-bar",
      p_participant_key: "g1",
    });
    expect(g1.error).toBeNull();
    const g2 = executeLocalRpc(db, "join_night", {
      p_venue_slug: "lic-bar",
      p_participant_key: "g2",
    });
    expect(g2.error?.message).toBe("LICENSE_LIMIT_GUESTS");

    // Admin adapter (.from, .rpc, .storage.from("track-audio"))
    const admin = createLocalAdminClient();
    const { data: venuesList, error: qErr } = await admin
      .from("venues")
      .select("id, slug")
      .eq("slug", "lic-bar");
    expect(qErr).toBeNull();
    expect(venuesList).toHaveLength(1);

    const { data: rpcPb } = await admin.rpc("get_playback_state", { p_venue_slug: "lic-bar" });
    expect((rpcPb as { ok: boolean }).ok).toBe(true);

    const storagePath = `${venueId}/song-1.mp3`;
    const audioBytes = new TextEncoder().encode("ID3-FAKE-MP3");
    const uploadRes = await admin.storage.from("track-audio").upload(storagePath, audioBytes, {
      contentType: "audio/mpeg",
      upsert: true,
    });
    expect(uploadRes.error).toBeNull();
    expect(fs.existsSync(path.join(tempDir, "media", venueId, "song-1.mp3"))).toBe(true);

    const { data: insertedTrack } = await admin
      .from("tracks")
      .insert({
        venue_id: venueId,
        source: "upload",
        title: "Local Track",
        artist: "Local",
        storage_path: storagePath,
        dedupe_key: "file:song1",
      })
      .select("id")
      .single();
    const trackId = (insertedTrack as { id: string }).id;

    const signedRes = await admin.storage.from("track-audio").createSignedUrl(storagePath, 3600);
    expect(signedRes.error).toBeNull();
    expect(signedRes.data?.signedUrl).toBe(`/api/audio?trackId=${encodeURIComponent(trackId)}`);

    // Path traversal blocked
    const traversalRes = await admin.storage.from("track-audio").upload("../escape.mp3", audioBytes);
    expect(traversalRes.error).toBeTruthy();

    const removeRes = await admin.storage.from("track-audio").remove([storagePath]);
    expect(removeRes.error).toBeNull();
    expect(fs.existsSync(path.join(tempDir, "media", venueId, "song-1.mp3"))).toBe(false);
  });

  it("enforces propose_track venue_settings limits, upload dedupeKey, and allows re-proposing played/skipped/vetoed tracks without votes UNIQUE crash", () => {
    const db = getLocalDb();
    const { venueId } = seedVenue(db, "limits-bar");
    executeLocalRpc(db, "owner_open_night", { p_venue_slug: "limits-bar" });
    executeLocalRpc(db, "join_night", { p_venue_slug: "limits-bar", p_participant_key: "g1" });
    executeLocalRpc(db, "join_night", { p_venue_slug: "limits-bar", p_participant_key: "g2" });

    // Configure strict limits for testing
    db.prepare(
      `UPDATE venue_settings
       SET explicit_filter_enabled = 1,
           explicit_keywords = ?,
           max_song_duration_seconds = 300,
           max_queue_size = 2,
           max_proposals_per_participant = 3
       WHERE venue_id = ?`,
    ).run(JSON.stringify(["prohibida", "puta"]), venueId);

    // 1. Explicit filter rejects keyword & explicit flag
    const explicitKwRes = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "limits-bar",
      p_participant_key: "g1",
      p_track: {
        title: "Cancion Prohibida",
        artist: "Banda X",
        durationSeconds: 180,
        youtubeVideoId: "exp1",
      },
    });
    expect(explicitKwRes.data).toEqual({ error: "explicit" });

    const explicitFlagRes = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "limits-bar",
      p_participant_key: "g1",
      p_track: {
        title: "Tema Limpio",
        artist: "Artista",
        durationSeconds: 180,
        youtubeVideoId: "exp2",
        isExplicit: true,
      },
    });
    expect(explicitFlagRes.data).toEqual({ error: "explicit" });

    // 2. Duration limit rejects too_long
    const tooLongRes = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "limits-bar",
      p_participant_key: "g1",
      p_track: {
        title: "Tema Largo",
        artist: "Artista",
        durationSeconds: 301,
        youtubeVideoId: "long1",
      },
    });
    expect(tooLongRes.data).toEqual({ error: "too_long" });

    // 3. Upload track derives file:<storagePath> dedupe_key when dedupeKey omitted
    const uploadProp = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "limits-bar",
      p_participant_key: "g1",
      p_track: {
        source: "upload",
        title: "Mi Tema Local",
        artist: "DJ Local",
        durationSeconds: 200,
        storagePath: `${venueId}/local-hit.mp3`,
      },
    });
    expect(uploadProp.error).toBeNull();
    const uploadItem = uploadProp.data as { itemId: string; trackId: string };
    const uploadTrackRow = db
      .prepare("SELECT dedupe_key, source, storage_path FROM tracks WHERE id = ?")
      .get(uploadItem.trackId) as {
      dedupe_key: string;
      source: string;
      storage_path: string;
    };
    expect(uploadTrackRow).toEqual({
      dedupe_key: `file:${venueId}/local-hit.mp3`,
      source: "upload",
      storage_path: `${venueId}/local-hit.mp3`,
    });

    // Clear cooldown for g1 so re-proposal/limit assertions are deterministic
    db.prepare("UPDATE participants SET last_proposed_at = NULL WHERE venue_id = ?").run(venueId);

    // Re-proposing after played / skipped / vetoed succeeds without UNIQUE crash on votes
    for (const endStatus of ["played", "skipped", "vetoed"] as const) {
      db.prepare("UPDATE queue_items SET status = ? WHERE venue_id = ? AND track_id = ?").run(
        endStatus,
        venueId,
        uploadItem.trackId,
      );
      db.prepare("UPDATE participants SET last_proposed_at = NULL, proposals_used = 0 WHERE venue_id = ?").run(
        venueId,
      );
      const repropose = executeLocalRpc(db, "propose_track", {
        p_venue_slug: "limits-bar",
        p_participant_key: "g1",
        p_track: {
          source: "upload",
          title: "Mi Tema Local",
          artist: "DJ Local",
          durationSeconds: 200,
          storagePath: `${venueId}/local-hit.mp3`,
        },
      });
      expect(repropose.error).toBeNull();
      expect((repropose.data as { trackId: string }).trackId).toBe(uploadItem.trackId);
    }

    // 4. Queue size limit rejects queue_full once max_queue_size = 2 is reached
    db.prepare("UPDATE participants SET last_proposed_at = NULL WHERE venue_id = ?").run(venueId);
    const secondItem = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "limits-bar",
      p_participant_key: "g1",
      p_track: {
        title: "Segundo Tema",
        artist: "Artista 2",
        durationSeconds: 180,
        youtubeVideoId: "q2",
      },
    });
    expect(secondItem.error).toBeNull();

    const thirdQueueFull = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "limits-bar",
      p_participant_key: "g2",
      p_track: {
        title: "Tercer Tema",
        artist: "Artista 3",
        durationSeconds: 180,
        youtubeVideoId: "q3",
      },
    });
    expect(thirdQueueFull.data).toEqual({ error: "queue_full" });

    // 5. max_proposals_per_participant rejects proposal_limit (raise queue cap to isolate limit)
    db.prepare("UPDATE venue_settings SET max_queue_size = 30, max_proposals_per_participant = 2 WHERE venue_id = ?").run(
      venueId,
    );
    db.prepare("UPDATE participants SET last_proposed_at = NULL WHERE venue_id = ?").run(venueId);
    const limitReached = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "limits-bar",
      p_participant_key: "g1",
      p_track: {
        title: "Cuarto Tema",
        artist: "Artista 4",
        durationSeconds: 180,
        youtubeVideoId: "q4",
      },
    });
    expect(limitReached.data).toEqual({ error: "proposal_limit" });
  });

  it("clears stale venue_playback_state.current_track across finished/failed/skip/close/reopen and supports enqueue_top priority without downgrading playing", () => {
    const db = getLocalDb();
    const { venueId } = seedVenue(db, "pb-bar");
    executeLocalRpc(db, "owner_open_night", { p_venue_slug: "pb-bar" });
    const paired = executeLocalRpc(db, "owner_pair_player", {
      p_venue_id: venueId,
      p_name: "TV Cabina",
    });
    const tvToken = (paired.data as { token: string }).token;

    // 1. play_now -> player_event("finished") clears nowPlaying
    executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "pb-bar",
      p_command: "play_now",
      p_payload: {
        track: { title: "Track Finish", artist: "DJ", youtubeVideoId: "fin1", durationSeconds: 180 },
      },
    });
    const state1 = executeLocalRpc(db, "get_night_state", { p_venue_slug: "pb-bar" });
    const np1 = (state1.data as { nowPlaying: { id: string } | null }).nowPlaying;
    expect(np1).not.toBeNull();

    executeLocalRpc(db, "player_event", {
      p_token: tvToken,
      p_action: "finished",
      p_item_id: np1!.id,
    });
    const stateAfterFinish = executeLocalRpc(db, "get_night_state", { p_venue_slug: "pb-bar" });
    expect((stateAfterFinish.data as { nowPlaying: unknown }).nowPlaying).toBeNull();

    // 2. play_now -> player_event("failed") clears nowPlaying
    executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "pb-bar",
      p_command: "play_now",
      p_payload: {
        track: { title: "Track Fail", artist: "DJ", youtubeVideoId: "fail1", durationSeconds: 180 },
      },
    });
    const np2 = (
      executeLocalRpc(db, "get_night_state", { p_venue_slug: "pb-bar" }).data as {
        nowPlaying: { id: string } | null;
      }
    ).nowPlaying;
    executeLocalRpc(db, "player_event", {
      p_token: tvToken,
      p_action: "failed",
      p_item_id: np2!.id,
    });
    expect(
      (
        executeLocalRpc(db, "get_night_state", { p_venue_slug: "pb-bar" }).data as {
          nowPlaying: unknown;
        }
      ).nowPlaying,
    ).toBeNull();

    // 3. play_now -> owner_queue_action("skip") clears nowPlaying
    executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "pb-bar",
      p_command: "play_now",
      p_payload: {
        track: { title: "Track Skip", artist: "DJ", youtubeVideoId: "skip1", durationSeconds: 180 },
      },
    });
    const np3 = (
      executeLocalRpc(db, "get_night_state", { p_venue_slug: "pb-bar" }).data as {
        nowPlaying: { id: string } | null;
      }
    ).nowPlaying;
    executeLocalRpc(db, "owner_queue_action", { p_item_id: np3!.id, p_action: "skip" });
    expect(
      (
        executeLocalRpc(db, "get_night_state", { p_venue_slug: "pb-bar" }).data as {
          nowPlaying: unknown;
        }
      ).nowPlaying,
    ).toBeNull();

    // 4. play_now -> close + open new night never leaks yesterday's current_track
    executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "pb-bar",
      p_command: "play_now",
      p_payload: {
        track: { title: "Ayer Track", artist: "DJ", youtubeVideoId: "old1", durationSeconds: 180 },
      },
    });
    executeLocalRpc(db, "owner_close_night", { p_venue_slug: "pb-bar" });
    executeLocalRpc(db, "owner_open_night", { p_venue_slug: "pb-bar" });
    expect(
      (
        executeLocalRpc(db, "get_night_state", { p_venue_slug: "pb-bar" }).data as {
          nowPlaying: unknown;
        }
      ).nowPlaying,
    ).toBeNull();

    // 5. enqueue_top sorts ahead of voted tracks, promotes 'proposed', displays 0 votes, and doesn't downgrade 'playing'
    executeLocalRpc(db, "join_night", { p_venue_slug: "pb-bar", p_participant_key: "g1" });
    const propRes = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "pb-bar",
      p_participant_key: "g1",
      p_track: { title: "Tema Propuesto", artist: "Banda", durationSeconds: 200, youtubeVideoId: "propTop" },
    });
    const propItem = propRes.data as { itemId: string; trackId: string };

    // Insert a high-vote queued track (6 votes) so vote_count=0 would fall behind it
    const nightOpen = db
      .prepare("SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' LIMIT 1")
      .get(venueId) as { id: string };
    const votedTrackId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO tracks (id, venue_id, source, title, artist, youtube_video_id, dedupe_key) VALUES (?, ?, 'youtube', 'Con Votos', 'Artista', 'voted1', 'yt:voted1')",
    ).run(votedTrackId, venueId);
    db.prepare(
      "INSERT INTO queue_items (id, venue_id, night_session_id, track_id, status, vote_count) VALUES (?, ?, ?, ?, 'queued', 6)",
    ).run(crypto.randomUUID(), venueId, nightOpen.id, votedTrackId);

    // Enqueue top a brand-new DJ track + promote existing proposed track
    executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "pb-bar",
      p_command: "enqueue_top",
      p_payload: {
        track: { title: "Tema Propuesto", artist: "Banda", youtubeVideoId: "propTop" },
      },
    });
    executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "pb-bar",
      p_command: "enqueue_top",
      p_payload: {
        track: { title: "DJ Prioridad", artist: "DJ", youtubeVideoId: "djtop1" },
      },
    });

    // Also start a playing track and verify enqueue_top on that same playing track leaves it playing
    executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "pb-bar",
      p_command: "play_now",
      p_payload: {
        track: { title: "Sonando Ahora", artist: "DJ", youtubeVideoId: "nowplay1" },
      },
    });
    executeLocalRpc(db, "send_playback_command", {
      p_venue_slug: "pb-bar",
      p_command: "enqueue_top",
      p_payload: {
        track: { title: "Sonando Ahora", artist: "DJ", youtubeVideoId: "nowplay1" },
      },
    });

    const queueState = executeLocalRpc(db, "get_night_state", { p_venue_slug: "pb-bar" }).data as {
      nowPlaying: { title: string } | null;
      queue: Array<{ id: string; title: string; voteCount: number; status: string }>;
    };
    expect(queueState.nowPlaying?.title).toBe("Sonando Ahora");
    expect(queueState.queue.map((q) => q.title)).toEqual([
      "Tema Propuesto",
      "DJ Prioridad",
      "Con Votos",
    ]);
    // Marker 99999 is sanitized to 0 for UI display while still sorting ahead of 6 votes
    expect(queueState.queue[0].id).toBe(propItem.itemId);
    expect(queueState.queue[0].voteCount).toBe(0);
    expect(queueState.queue[1].voteCount).toBe(0);
    expect(queueState.queue[2].voteCount).toBe(6);

    // player_state also sanitizes 99999 -> 0
    const pState = executeLocalRpc(db, "player_state", { p_token: tvToken }).data as {
      queue: Array<{ title: string; voteCount: number }>;
    };
    expect(pState.queue[0]).toMatchObject({ title: "Tema Propuesto", voteCount: 0 });
    expect(pState.queue[2]).toMatchObject({ title: "Con Votos", voteCount: 6 });
  });

  it("provides full Party Mode parity in get_night_state, join_night initial credits, and cast_party_turbo_vote guards", () => {
    const db = getLocalDb();
    seedVenue(db, "party-house");
    executeLocalRpc(db, "owner_open_night", { p_venue_slug: "party-house" });

    // Configure hybrid_turbo party with 4 votes per guest and 180s turbo cooldown
    executeLocalRpc(db, "update_party_settings", {
      p_venue_slug: "party-house",
      p_patch: {
        venueType: "party",
        partyMode: "hybrid_turbo",
        votesPerGuest: 4,
        minVotesToQueue: 4,
        turboCooldownSeconds: 180,
      },
    });

    // 1. join_night immediately grants votesPerGuest credits without requiring reset_party_guest_votes
    const join1 = executeLocalRpc(db, "join_night", {
      p_venue_slug: "party-house",
      p_participant_key: "party-guest-1",
    });
    expect(join1.data).toMatchObject({ credits: 4, proposalsUsed: 0 });

    const join2 = executeLocalRpc(db, "join_night", {
      p_venue_slug: "party-house",
      p_participant_key: "party-guest-2",
    });
    expect(join2.data).toMatchObject({ credits: 4, proposalsUsed: 0 });

    // 2. get_night_state exposes both top-level partyConfig and settings.partyConfig
    const nsRes = executeLocalRpc(db, "get_night_state", {
      p_venue_slug: "party-house",
      p_participant_key: "party-guest-1",
    });
    const parsed = nightStateSchema.parse(nsRes.data);
    expect(parsed.partyConfig).toMatchObject({
      venueType: "party",
      partyMode: "hybrid_turbo",
      votesPerGuest: 4,
      minVotesToQueue: 4,
      turboCooldownSeconds: 180,
    });
    expect(parsed.settings.partyConfig).toEqual(parsed.partyConfig);

    // 3. New guest can immediately cast_vote using initialized party credits
    const prop = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "party-house",
      p_participant_key: "party-guest-1",
      p_track: { title: "Fiesta Song", artist: "DJ", youtubeVideoId: "fiesta1" },
    }).data as { itemId: string; status: string };
    expect(prop.status).toBe("proposed");

    const voteOk = executeLocalRpc(db, "cast_vote", {
      p_queue_item_id: prop.itemId,
      p_participant_key: "party-guest-2",
    });
    expect(voteOk.data).toMatchObject({ ok: true, voteCount: 2, balance: 3 });

    // 4. cast_party_turbo_vote succeeds once, then enforces turbo_cooldown_seconds
    const turbo1 = executeLocalRpc(db, "cast_party_turbo_vote", {
      p_queue_item_id: prop.itemId,
      p_participant_key: "party-guest-2",
    });
    expect(turbo1.data).toEqual({
      itemId: prop.itemId,
      voteCount: 5,
      status: "queued",
      promotedToQueue: true,
    });

    const turboCooldown = executeLocalRpc(db, "cast_party_turbo_vote", {
      p_queue_item_id: prop.itemId,
      p_participant_key: "party-guest-2",
    });
    expect(turboCooldown.data).toMatchObject({ ok: false, error: "turbo_cooldown_active" });
    expect((turboCooldown.data as { remainingSeconds: number }).remainingSeconds).toBeGreaterThan(0);

    // Rejects played/vetoed/skipped items
    db.prepare("UPDATE queue_items SET status = 'played' WHERE id = ?").run(prop.itemId);
    const turboPlayed = executeLocalRpc(db, "cast_party_turbo_vote", {
      p_queue_item_id: prop.itemId,
      p_participant_key: "party-guest-1",
    });
    expect(turboPlayed.data).toEqual({ ok: false, error: "item_closed" });

    // Unlimited votesPerGuest = 0 initializes credits to 99999 on join_night
    executeLocalRpc(db, "update_party_settings", {
      p_venue_slug: "party-house",
      p_patch: { votesPerGuest: 0 },
    });
    const joinUnlimited = executeLocalRpc(db, "join_night", {
      p_venue_slug: "party-house",
      p_participant_key: "party-guest-unlimited",
    });
    expect(joinUnlimited.data).toMatchObject({ credits: 99999 });

    // Rejects cast_party_turbo_vote on closed night
    const prop2 = executeLocalRpc(db, "propose_track", {
      p_venue_slug: "party-house",
      p_participant_key: "party-guest-unlimited",
      p_track: { title: "Closing Song", artist: "DJ", youtubeVideoId: "fiesta2" },
    }).data as { itemId: string };
    executeLocalRpc(db, "owner_close_night", { p_venue_slug: "party-house" });
    const turboClosed = executeLocalRpc(db, "cast_party_turbo_vote", {
      p_queue_item_id: prop2.itemId,
      p_participant_key: "party-guest-1",
    });
    expect(turboClosed.data).toEqual({ ok: false, error: "night_closed" });
  });
});

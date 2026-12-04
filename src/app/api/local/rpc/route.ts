import { NextRequest, NextResponse } from "next/server";
import { isLocalRuntime } from "@/lib/local/runtime";
import { getLocalDb } from "@/lib/local/db/connection";
import { ensureDbSchemaReady } from "@/lib/local/db/rpc-schema";
import { executeLocalRpc, type LocalRpcContext } from "@/lib/local/db/rpcs";
import { getLocalSessionFromRequest } from "@/lib/local/auth/session";
import { resolveActiveSessionUser } from "@/lib/local/auth/local-auth-service";

export const dynamic = "force-dynamic";

const PRIVILEGED_OPERATOR_RPCS = new Set([
  "confirm_tv_pairing_code",
  "send_playback_command",
  "resolve_voting_round",
  "reset_party_guest_votes",
  "update_party_settings",
  "list_venue_player_devices",
  "update_tv_device_display",
  "increment_code_prints",
]);

const STAFF_FORBIDDEN_RPCS = new Set([
  "owner_create_staff",
  "owner_list_staff",
  "owner_reset_staff_pin",
  "owner_toggle_staff_active",
  "owner_delete_track",
  "owner_pair_player",
  "owner_revoke_player",
  "owner_reorder_fallback",
]);

const PUBLIC_RPCS = new Set([
  "join_night",
  "redeem_code",
  "propose_track",
  "cast_vote",
  "cast_party_turbo_vote",
  "get_night_state",
  "get_playback_state",
  "request_tv_pairing_code",
  "check_tv_pairing_status",
  "player_state",
  "player_event",
  "get_code_history",
]);

function isPrivilegedRpc(fnName: string): boolean {
  return fnName.startsWith("owner_") || PRIVILEGED_OPERATOR_RPCS.has(fnName);
}

export async function POST(req: NextRequest) {
  if (!isLocalRuntime()) {
    return NextResponse.json({ data: null, error: { message: "Not found" } }, { status: 404 });
  }

  let body: { fnName?: unknown; params?: unknown };
  try {
    body = (await req.json()) as { fnName?: unknown; params?: unknown };
  } catch {
    return NextResponse.json(
      { data: null, error: { message: "Invalid JSON body", code: "400" } },
      { status: 400 },
    );
  }

  const fnName = typeof body.fnName === "string" ? body.fnName.trim() : "";
  if (!fnName) {
    return NextResponse.json(
      { data: null, error: { message: "fnName is required", code: "400" } },
      { status: 400 },
    );
  }

  const privileged = isPrivilegedRpc(fnName);
  const isPublic = PUBLIC_RPCS.has(fnName);
  if (!privileged && !isPublic) {
    return NextResponse.json(
      { data: null, error: { message: `RPC '${fnName}' is not allowed`, code: "42501" } },
      { status: 403 },
    );
  }

  const params =
    body.params && typeof body.params === "object" && !Array.isArray(body.params)
      ? (body.params as Record<string, unknown>)
      : {};

  const db = getLocalDb();
  ensureDbSchemaReady(db);

  const sessionPayload = getLocalSessionFromRequest(req);
  const activeUser = sessionPayload ? resolveActiveSessionUser(sessionPayload, db) : null;
  const context: LocalRpcContext = {};

  const guestParticipantHeader = req.headers.get("x-poneleplay-participant-id")?.trim();
  if (guestParticipantHeader) {
    context.participantKey = guestParticipantHeader;
    context.authUserId = guestParticipantHeader;
  }

  if (privileged) {
    if (!sessionPayload || !activeUser) {
      return NextResponse.json(
        { data: null, error: { message: "Authentication required", code: "401" } },
        { status: 401 },
      );
    }

    if (activeUser.role === "staff") {
      if (STAFF_FORBIDDEN_RPCS.has(fnName)) {
        return NextResponse.json(
          { data: null, error: { message: "Owner permission required", code: "42501" } },
          { status: 403 },
        );
      }
      const reqVenueId = typeof params.p_venue_id === "string" ? params.p_venue_id.trim() : "";
      const reqVenueSlug = typeof params.p_venue_slug === "string" ? params.p_venue_slug.trim() : "";
      if (
        (reqVenueId && reqVenueId !== activeUser.venueId) ||
        (reqVenueSlug && reqVenueSlug !== activeUser.venueSlug)
      ) {
        return NextResponse.json(
          { data: null, error: { message: "Forbidden venue scope", code: "42501" } },
          { status: 403 },
        );
      }

      const venueRow = db
        .prepare("SELECT owner_id FROM venues WHERE id = ? LIMIT 1")
        .get(activeUser.venueId) as { owner_id: string } | undefined;
      context.ownerId = venueRow?.owner_id ?? activeUser.id;
    } else {
      context.ownerId = sessionPayload.userId;
    }
  } else if (activeUser) {
    if (activeUser.role === "owner") {
      context.ownerId = sessionPayload!.userId;
    } else {
      const venueRow = db
        .prepare("SELECT owner_id FROM venues WHERE id = ? LIMIT 1")
        .get(activeUser.venueId) as { owner_id: string } | undefined;
      context.ownerId = venueRow?.owner_id ?? activeUser.id;
    }
  }

  const result = executeLocalRpc(db, fnName, params, context);
  return NextResponse.json(result);
}

import { NextRequest, NextResponse } from "next/server";
import { isLocalRuntime } from "@/lib/local/runtime";
import { getLocalDb } from "@/lib/local/db/connection";
import { ensureDbSchemaReady } from "@/lib/local/db/rpc-schema";
import { getLocalSessionFromRequest } from "@/lib/local/auth/session";
import { resolveActiveSessionUser } from "@/lib/local/auth/local-auth-service";
import { getMachineId } from "@/lib/local/license/machine-id";
import {
  activateLicenseKey,
  getCurrentLicenseStatus,
  getLicenseStateMetadata,
  LicenseError,
  type LicenseStatus,
} from "@/lib/local/license/license-service";

export const dynamic = "force-dynamic";

function notFoundInCloud() {
  return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
}

function authorizeOperator(
  req: NextRequest,
  requireOwner: boolean,
):
  | { ok: true; db: ReturnType<typeof getLocalDb> }
  | { ok: false; response: NextResponse } {
  const db = getLocalDb();
  ensureDbSchemaReady(db);

  const sessionPayload = getLocalSessionFromRequest(req);
  const activeUser = sessionPayload ? resolveActiveSessionUser(sessionPayload, db) : null;
  if (!sessionPayload || !activeUser) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "Authentication required" },
        { status: 401 },
      ),
    };
  }

  if (requireOwner && activeUser.role !== "owner") {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "Owner permission required" },
        { status: 403 },
      ),
    };
  }

  return { ok: true, db };
}

export async function GET(req: NextRequest) {
  if (!isLocalRuntime()) {
    return notFoundInCloud();
  }

  const auth = authorizeOperator(req, false);
  if (!auth.ok) {
    return auth.response;
  }

  const machineId = getMachineId();
  try {
    const license = getCurrentLicenseStatus(auth.db, machineId);
    return NextResponse.json({
      ok: true,
      machineId,
      license,
    });
  } catch (err) {
    if (err instanceof LicenseError && err.code === "CLOCK_ROLLBACK_DETECTED") {
      const meta = getLicenseStateMetadata(auth.db);
      const fallbackStatus: LicenseStatus = {
        valid: false,
        status: "invalid",
        plan: meta?.plan ?? "trial_7d",
        code: "CLOCK_ROLLBACK_DETECTED",
        machineId,
        limits: { maxTvs: 0, maxGuests: 0 },
        maxTvs: 0,
        maxGuests: 0,
        activatedAt: meta?.activated_at ?? Date.now(),
        expiresAt: meta?.expires_at ?? null,
        lastSeenAt: meta?.last_seen_at ?? Date.now(),
        clockRollbackDetected: true,
        daysRemaining: 0,
      };
      return NextResponse.json({
        ok: true,
        machineId,
        license: fallbackStatus,
      });
    }

    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "No se pudo consultar la licencia.",
      },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  if (!isLocalRuntime()) {
    return notFoundInCloud();
  }

  const auth = authorizeOperator(req, true);
  if (!auth.ok) {
    return auth.response;
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  const rawKey =
    typeof body.licenseKey === "string"
      ? body.licenseKey
      : typeof body.key === "string"
        ? body.key
        : "";
  if (!rawKey.trim()) {
    return NextResponse.json(
      {
        ok: false,
        error: "Ingresá una clave de licencia.",
        code: "INVALID_FORMAT",
      },
      { status: 400 },
    );
  }

  const machineId = getMachineId();
  try {
    const license = activateLicenseKey(auth.db, rawKey, machineId);
    return NextResponse.json({
      ok: true,
      machineId,
      license,
    });
  } catch (err) {
    if (err instanceof LicenseError) {
      return NextResponse.json(
        {
          ok: false,
          error: err.detail,
          code: err.code,
        },
        { status: err.statusCode },
      );
    }

    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "No se pudo activar la licencia.",
      },
      { status: 500 },
    );
  }
}

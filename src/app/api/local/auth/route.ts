import { NextRequest, NextResponse } from "next/server";
import { isLocalRuntime } from "@/lib/local/runtime";
import { getLocalDb } from "@/lib/local/db/connection";
import { ensureDbSchemaReady } from "@/lib/local/db/rpc-schema";
import {
  isInitialSetupCompleted,
  LocalAuthError,
  loginWithEmailPassword,
  loginWithPin,
  resolveActiveSessionUser,
  setupInitialOwnerAndVenue,
  type LocalAuthUser,
} from "@/lib/local/auth/local-auth-service";
import {
  createSessionPayload,
  getLocalSessionFromRequest,
  LOCAL_SESSION_COOKIE_NAME,
  LOCAL_SESSION_TTL_SECONDS,
  signSessionToken,
} from "@/lib/local/auth/session";

export const dynamic = "force-dynamic";

function notFoundInCloud() {
  return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
}

function isHttpsRequest(req: NextRequest): boolean {
  const forwardedProto = req.headers.get("x-forwarded-proto");
  if (forwardedProto) {
    return forwardedProto.split(",")[0].trim().toLowerCase() === "https";
  }
  return req.nextUrl.protocol === "https:";
}

function attachSessionCookie(
  res: NextResponse,
  token: string,
  req: NextRequest,
  maxAge = LOCAL_SESSION_TTL_SECONDS,
): void {
  res.cookies.set(LOCAL_SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: isHttpsRequest(req),
    maxAge,
  });
}

function clearSessionCookie(res: NextResponse, req: NextRequest): void {
  res.cookies.set(LOCAL_SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: isHttpsRequest(req),
    maxAge: 0,
  });
}

function toSessionResponse(user: LocalAuthUser, exp: number) {
  return {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      venueId: user.venueId,
      venueSlug: user.venueSlug,
      user_metadata: {
        name: user.name,
        role: user.role,
        venue_id: user.venueId,
        venue_slug: user.venueSlug,
      },
    },
    expiresAt: exp,
  };
}

export async function GET(req: NextRequest) {
  if (!isLocalRuntime()) {
    return notFoundInCloud();
  }

  const db = getLocalDb();
  ensureDbSchemaReady(db);
  const setupCompleted = isInitialSetupCompleted(db);
  const payload = getLocalSessionFromRequest(req);

  if (!payload) {
    return NextResponse.json({
      ok: true,
      setupCompleted,
      user: null,
      session: null,
    });
  }

  const user = resolveActiveSessionUser(payload, db);
  if (!user) {
    const res = NextResponse.json({
      ok: true,
      setupCompleted,
      user: null,
      session: null,
    });
    clearSessionCookie(res, req);
    return res;
  }

  const session = toSessionResponse(user, payload.exp);
  return NextResponse.json({
    ok: true,
    setupCompleted,
    user: session.user,
    session,
  });
}

export async function POST(req: NextRequest) {
  if (!isLocalRuntime()) {
    return notFoundInCloud();
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  const rawAction = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  const action =
    rawAction || (typeof body.pin === "string" ? "pin" : "login");

  if (action === "signout" || action === "logout") {
    const res = NextResponse.json({ ok: true });
    clearSessionCookie(res, req);
    return res;
  }

  const db = getLocalDb();
  ensureDbSchemaReady(db);

  if (action === "setup" || action === "register") {
    try {
      const setup = await setupInitialOwnerAndVenue(
        {
          venueName: typeof body.venueName === "string" ? body.venueName : "",
          email: typeof body.email === "string" ? body.email : "",
          password: typeof body.password === "string" ? body.password : "",
          slug: typeof body.slug === "string" ? body.slug : undefined,
          venueType: body.venueType === "party" ? "party" : "bar",
        },
        db,
      );

      const payload = createSessionPayload({
        userId: setup.userId,
        venueId: setup.venueId,
        role: "owner",
        email: setup.email,
        name: typeof body.venueName === "string" ? body.venueName.trim() : setup.slug,
      });
      const token = signSessionToken(payload);
      const user: LocalAuthUser = {
        id: setup.userId,
        email: setup.email,
        name: typeof body.venueName === "string" ? body.venueName.trim() : setup.slug,
        role: "owner",
        venueId: setup.venueId,
        venueSlug: setup.slug,
      };
      const session = toSessionResponse(user, payload.exp);

      const res = NextResponse.json({
        ok: true,
        user: session.user,
        session,
        venueId: setup.venueId,
        slug: setup.slug,
      });
      attachSessionCookie(res, token, req);
      return res;
    } catch (err) {
      if (err instanceof LocalAuthError) {
        return NextResponse.json({ ok: false, error: err.message, code: err.code }, { status: err.status });
      }
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : "Error en el setup inicial" },
        { status: 500 },
      );
    }
  }

  if (action === "pin") {
    const pin = typeof body.pin === "string" ? body.pin : "";
    const venueId = typeof body.venueId === "string" ? body.venueId : undefined;
    const venueSlug = typeof body.venueSlug === "string" ? body.venueSlug : undefined;
    const staffId = typeof body.staffId === "string" ? body.staffId : undefined;
    const clientKey =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip")?.trim() ||
      "local";

    const result = await loginWithPin(pin, { venueId, venueSlug, staffId, clientKey }, db);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.code === "RATE_LIMITED" ? 429 : 401 },
      );
    }

    const session = toSessionResponse(result.user, result.payload.exp);
    const res = NextResponse.json({
      ok: true,
      user: session.user,
      session,
    });
    attachSessionCookie(res, result.token, req);
    return res;
  }

  if (action === "login") {
    const email = typeof body.email === "string" ? body.email : "";
    const password = typeof body.password === "string" ? body.password : "";
    const result = await loginWithEmailPassword(email, password, db);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.code === "RATE_LIMITED" ? 429 : 401 },
      );
    }

    const session = toSessionResponse(result.user, result.payload.exp);
    const res = NextResponse.json({
      ok: true,
      user: session.user,
      session,
    });
    attachSessionCookie(res, result.token, req);
    return res;
  }

  return NextResponse.json({ ok: false, error: "Unsupported auth action" }, { status: 400 });
}

export async function DELETE(req: NextRequest) {
  if (!isLocalRuntime()) {
    return notFoundInCloud();
  }

  const res = NextResponse.json({ ok: true });
  clearSessionCookie(res, req);
  return res;
}

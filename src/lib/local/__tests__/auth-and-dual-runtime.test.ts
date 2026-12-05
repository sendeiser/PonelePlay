// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { isLocalRuntime } from "../runtime";
import { hashPassword, verifyPassword } from "../auth/password";
import {
  getSessionSecret,
  LOCAL_SESSION_COOKIE_NAME,
  signSessionToken,
  verifySessionToken,
  type LocalSessionPayload,
} from "../auth/session";
import {
  isInitialSetupCompleted,
  loginWithEmailPassword,
  loginWithPin,
  setupInitialOwnerAndVenue,
} from "../auth/local-auth-service";
import { closeLocalDb, getLocalDb } from "../db/connection";
import { ensureDbSchemaReady } from "../db/rpc-schema";
import { executeLocalRpc } from "../db/rpcs";
import { createLocalBrowserClient } from "../db/browser-adapter";
import { parsePublicEnv } from "../../api/env";
import { createAdminSupabase } from "../../api/supabase/admin";
import { createBrowserSupabase } from "../../api/supabase/browser";
import { middleware } from "../../../middleware";
import {
  DELETE as localAuthDelete,
  GET as localAuthGet,
  POST as localAuthPost,
} from "../../../app/api/local/auth/route";
import { POST as localQueryPost } from "../../../app/api/local/query/route";
import { POST as localRpcPost } from "../../../app/api/local/rpc/route";
import { GET as localRuntimeInfoGet } from "../../../app/api/local/runtime-info/route";
import { POST as registerOwnerPost } from "../../../app/api/auth/register-owner/route";
import { GET as tvFeedGet } from "../../../app/api/tv/[slug]/route";
import { POST as tvPairPost } from "../../../app/api/tv/pair/route";
import { GET as audioGet } from "../../../app/api/audio/route";
import {
  registerLocalLicensePolicyHook,
  resetLocalLicensePolicyHook,
} from "../db/rpcs";
import { initializeTrialIfNeeded } from "../license/license-service";
import { getMachineId } from "../license/machine-id";

describe("local auth, dual-runtime adapters, middleware, and /api/local routes", () => {
  let tempDir: string;
  const originalRuntime = process.env.PONELEPLAY_RUNTIME;
  const originalPublicRuntime = process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
  const originalDataDir = process.env.PONELEPLAY_DATA_DIR;
  const originalSessionSecret = process.env.PONELEPLAY_SESSION_SECRET;
  const originalSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalSupabaseAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const originalServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-auth-"));
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    process.env.PONELEPLAY_DATA_DIR = tempDir;
    delete process.env.PONELEPLAY_SESSION_SECRET;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete (globalThis as { __PONELEPLAY_RUNTIME__?: unknown }).__PONELEPLAY_RUNTIME__;
    delete (globalThis as { __PONELEPLAY_LAN_PORT__?: unknown }).__PONELEPLAY_LAN_PORT__;
    resetLocalLicensePolicyHook();
    closeLocalDb();

    const restore = (key: string, val: string | undefined) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restore("PONELEPLAY_RUNTIME", originalRuntime);
    restore("NEXT_PUBLIC_PONELEPLAY_RUNTIME", originalPublicRuntime);
    restore("PONELEPLAY_DATA_DIR", originalDataDir);
    restore("PONELEPLAY_SESSION_SECRET", originalSessionSecret);
    restore("NEXT_PUBLIC_SUPABASE_URL", originalSupabaseUrl);
    restore("NEXT_PUBLIC_SUPABASE_ANON_KEY", originalSupabaseAnon);
    restore("SUPABASE_SERVICE_ROLE_KEY", originalServiceRole);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("hashPassword & verifyPassword use salted scrypt and constant-time comparison", () => {
    const hash1 = hashPassword("MiClaveSegura2026!");
    const hash2 = hashPassword("MiClaveSegura2026!");

    expect(hash1).toMatch(/^scrypt:[a-f0-9]+:[a-f0-9]+$/);
    expect(hash1).not.toBe(hash2);
    expect(verifyPassword("MiClaveSegura2026!", hash1)).toBe(true);
    expect(verifyPassword("MiClaveSegura2026!", hash2)).toBe(true);
    expect(verifyPassword("clave-incorrecta", hash1)).toBe(false);
    expect(verifyPassword("", hash1)).toBe(false);
    expect(verifyPassword("MiClaveSegura2026!", "malformed-hash")).toBe(false);
    expect(verifyPassword("MiClaveSegura2026!", "scrypt:abc:zzzz")).toBe(false);
  });

  it("signSessionToken & verifySessionToken validate HMAC-SHA256, exp, and persist session.secret", () => {
    const secret = getSessionSecret();
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    const secretFilePath = path.join(tempDir, "session.secret");
    expect(fs.existsSync(secretFilePath)).toBe(true);
    expect(fs.readFileSync(secretFilePath, "utf8").trim()).toBe(secret);

    const payload: LocalSessionPayload = {
      userId: "owner-1",
      venueId: "venue-1",
      role: "owner",
      email: "dueno@bar.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    };

    const token = signSessionToken(payload);
    const verified = verifySessionToken(token);
    expect(verified).not.toBeNull();
    expect(verified?.userId).toBe("owner-1");
    expect(verified?.venueId).toBe("venue-1");
    expect(verified?.role).toBe("owner");

    // Simulate process restart: clear env var, secret should reload from <dataDir>/session.secret
    delete process.env.PONELEPLAY_SESSION_SECRET;
    expect(getSessionSecret()).toBe(secret);
    expect(verifySessionToken(token)?.userId).toBe("owner-1");

    // Tampered token fails
    const [p, s] = token.split(".");
    const tamperedSig = s.slice(0, -1) + (s.endsWith("A") ? "B" : "A");
    expect(verifySessionToken(`${p}.${tamperedSig}`)).toBeNull();

    // Expired token fails
    const expiredToken = signSessionToken({
      ...payload,
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    expect(verifySessionToken(expiredToken)).toBeNull();
  });

  it("local-auth-service supports single initial setup, owner email+password login, and staff PIN login", async () => {
    const db = getLocalDb();
    ensureDbSchemaReady(db);
    expect(isInitialSetupCompleted(db)).toBe(false);

    const setup = await setupInitialOwnerAndVenue(
      {
        venueName: "Bar Aurora",
        email: "Owner@Aurora.com",
        password: "super-secret-password",
      },
      db,
    );

    expect(setup.userId).toBeTruthy();
    expect(setup.venueId).toBeTruthy();
    expect(isInitialSetupCompleted(db)).toBe(true);

    // Verify created rows in venues, venue_settings, local_users, venue_playlists
    const venue = db.prepare("SELECT * FROM venues WHERE id = ?").get(setup.venueId) as {
      id: string;
      owner_id: string;
      slug: string;
    };
    expect(venue.owner_id).toBe(setup.userId);
    expect(venue.slug).toBe("bar-aurora");

    const settings = db
      .prepare("SELECT * FROM venue_settings WHERE venue_id = ?")
      .get(setup.venueId) as { voting_mode: string };
    expect(settings.voting_mode).toBe("rounds");

    const ownerUser = db
      .prepare("SELECT * FROM local_users WHERE id = ?")
      .get(setup.userId) as { role: string; email: string; password_hash: string };
    expect(ownerUser.role).toBe("owner");
    expect(ownerUser.email).toBe("owner@aurora.com");
    expect(ownerUser.password_hash.startsWith("scrypt:")).toBe(true);

    const playlists = db
      .prepare("SELECT * FROM venue_playlists WHERE venue_id = ?")
      .all(setup.venueId) as Array<{ name: string }>;
    expect(playlists.length).toBeGreaterThanOrEqual(1);

    // Second setup attempt must fail (unique setup)
    await expect(
      setupInitialOwnerAndVenue(
        {
          venueName: "Otro Bar",
          email: "otro@bar.com",
          password: "password123",
        },
        db,
      ),
    ).rejects.toThrow();

    // Owner email+password login
    const badLogin = await loginWithEmailPassword("owner@aurora.com", "wrong-pass", db);
    expect(badLogin.ok).toBe(false);

    const okLogin = await loginWithEmailPassword("  OWNER@aurora.com ", "super-secret-password", db);
    expect(okLogin.ok).toBe(true);
    if (okLogin.ok) {
      expect(okLogin.user.id).toBe(setup.userId);
      expect(okLogin.user.role).toBe("owner");
      expect(okLogin.user.venueSlug).toBe("bar-aurora");
      expect(verifySessionToken(okLogin.token)?.userId).toBe(setup.userId);
    }

    // Staff created via owner_create_staff RPC can log in via PIN
    const createStaffRes = executeLocalRpc(
      db,
      "owner_create_staff",
      {
        p_venue_id: setup.venueId,
        p_name: "Mozo Juan",
        p_pin: "482910",
      },
      { ownerId: setup.userId },
    );
    expect(createStaffRes.error).toBeNull();

    const badPin = await loginWithPin("000000", { venueId: setup.venueId }, db);
    expect(badPin.ok).toBe(false);

    const okPin = await loginWithPin("482910", { venueId: setup.venueId }, db);
    expect(okPin.ok).toBe(true);
    if (okPin.ok) {
      expect(okPin.user.role).toBe("staff");
      expect(okPin.user.venueId).toBe(setup.venueId);
      expect(verifySessionToken(okPin.token)?.role).toBe("staff");
    }
  });

  it("Review Focus #2: parsePublicEnv and Supabase adapters isolate local vs cloud runtime strictly", () => {
    // Cloud mode (PONELEPLAY_RUNTIME undefined)
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    expect(() => parsePublicEnv({})).toThrow(/Missing environment variable/);

    // In cloud mode without Supabase env vars, createAdminSupabase() must NOT fall back to SQLite
    expect(() => createAdminSupabase()).toThrow();

    // With cloud Supabase env vars present, createAdminSupabase() & createBrowserSupabase() use Supabase clients
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key-cloud";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-cloud";

    const cloudAdmin = createAdminSupabase() as unknown as Record<string, unknown>;
    expect(cloudAdmin.supabaseUrl).toBe("https://example.supabase.co");

    const cloudBrowser = createBrowserSupabase() as unknown as Record<string, unknown>;
    expect(cloudBrowser.supabaseUrl).toBe("https://example.supabase.co");

    // Local mode (PONELEPLAY_RUNTIME=local): parsePublicEnv({}) does not require Supabase vars
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.PONELEPLAY_RUNTIME = "local";

    expect(() => parsePublicEnv({})).not.toThrow();

    // Also works when NEXT_PUBLIC_PONELEPLAY_RUNTIME=local
    delete process.env.PONELEPLAY_RUNTIME;
    process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = "local";
    expect(() => parsePublicEnv({})).not.toThrow();

    // In local mode, adapters return local SQLite / fetch-backed clients without Supabase env vars
    process.env.PONELEPLAY_RUNTIME = "local";
    const localAdmin = createAdminSupabase() as unknown as Record<string, unknown>;
    expect(localAdmin.supabaseUrl).toBeUndefined();
    expect(typeof localAdmin.from).toBe("function");
    expect(typeof localAdmin.rpc).toBe("function");

    const localBrowser = createBrowserSupabase() as unknown as Record<string, unknown>;
    expect(localBrowser.supabaseUrl).toBeUndefined();
    expect(typeof localBrowser.from).toBe("function");
    expect(typeof localBrowser.rpc).toBe("function");
    expect(localBrowser.auth).toBeDefined();

    // Explicit PONELEPLAY_RUNTIME ("cloud" or "") must override NEXT_PUBLIC_PONELEPLAY_RUNTIME="local"
    process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = "local";
    for (const explicitOverride of ["cloud", ""]) {
      process.env.PONELEPLAY_RUNTIME = explicitOverride;
      expect(isLocalRuntime()).toBe(false);
      expect(() => parsePublicEnv({})).toThrow(/Missing environment variable/);

      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      expect(() => createAdminSupabase()).toThrow();

      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key-cloud";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-cloud";

      const overriddenAdmin = createAdminSupabase() as unknown as Record<string, unknown>;
      expect(overriddenAdmin.supabaseUrl).toBe("https://example.supabase.co");

      const overriddenBrowser = createBrowserSupabase() as unknown as Record<string, unknown>;
      expect(overriddenBrowser.supabaseUrl).toBe("https://example.supabase.co");
    }
  });

  it("middleware protects /panel/* in local mode with Web Crypto HMAC and preserves cloud mode", async () => {
    // Cloud mode: no auth cookie -> redirects to /login
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    const cloudReq = new NextRequest("http://localhost:3000/panel/cabina");
    const cloudRes = await middleware(cloudReq);
    expect(cloudRes.status).toBe(307);
    expect(new URL(cloudRes.headers.get("location")!).pathname).toBe("/login");

    // Local mode: missing cookie -> redirects to /panel/login
    process.env.PONELEPLAY_RUNTIME = "local";
    const secret = getSessionSecret();
    expect(process.env.PONELEPLAY_SESSION_SECRET).toBe(secret);

    const noCookieReq = new NextRequest("http://localhost:3000/panel/cabina");
    const noCookieRes = await middleware(noCookieReq);
    expect(noCookieRes.status).toBe(307);
    const redirectLocation = new URL(noCookieRes.headers.get("location")!);
    expect(redirectLocation.pathname).toBe("/panel/login");
    expect(redirectLocation.searchParams.get("next")).toBe("/panel/cabina");

    // /panel/login itself is NOT redirected (no redirect loop)
    const loginPageReq = new NextRequest("http://localhost:3000/panel/login");
    const loginPageRes = await middleware(loginPageReq);
    expect(loginPageRes.status).toBe(200);
    expect(loginPageRes.headers.get("location")).toBeNull();

    // Tampered cookie -> redirects to /panel/login
    const badCookieReq = new NextRequest("http://localhost:3000/panel/cabina", {
      headers: { cookie: `${LOCAL_SESSION_COOKIE_NAME}=bad.token` },
    });
    const badCookieRes = await middleware(badCookieReq);
    expect(badCookieRes.status).toBe(307);
    expect(new URL(badCookieRes.headers.get("location")!).pathname).toBe("/panel/login");

    // Valid HMAC cookie -> passes (NextResponse.next())
    const validToken = signSessionToken({
      userId: "owner-1",
      venueId: "venue-1",
      role: "owner",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const okCookieReq = new NextRequest("http://localhost:3000/panel/cabina", {
      headers: { cookie: `${LOCAL_SESSION_COOKIE_NAME}=${validToken}` },
    });
    const okCookieRes = await middleware(okCookieReq);
    expect(okCookieRes.status).toBe(200);
    expect(okCookieRes.headers.get("location")).toBeNull();

    // Explicit PONELEPLAY_RUNTIME="cloud" or "" overrides NEXT_PUBLIC_PONELEPLAY_RUNTIME="local" in middleware
    process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = "local";
    for (const overrideVal of ["cloud", ""]) {
      process.env.PONELEPLAY_RUNTIME = overrideVal;
      const overrideRes = await middleware(new NextRequest("http://localhost:3000/panel/cabina"));
      expect(overrideRes.status).toBe(307);
      expect(new URL(overrideRes.headers.get("location")!).pathname).toBe("/login");
    }
  });

  it("/api/local/* endpoints return 404 when !isLocalRuntime(), enforce query whitelist & RPC auth, and wire browser-adapter", async () => {
    // 1. Fail-closed 404 when not local runtime
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;

    const r404Query = await localQueryPost(
      new NextRequest("http://localhost:3000/api/local/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ table: "venues", operation: "select" }),
      }),
    );
    expect(r404Query.status).toBe(404);

    const r404Rpc = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fnName: "get_playback_state", params: {} }),
      }),
    );
    expect(r404Rpc.status).toBe(404);

    const r404Auth = await localAuthGet(new NextRequest("http://localhost:3000/api/local/auth"));
    expect(r404Auth.status).toBe(404);

    const r404Info = await localRuntimeInfoGet();
    expect(r404Info.status).toBe(404);

    // 2. Enable local runtime
    process.env.PONELEPLAY_RUNTIME = "local";

    // /api/local/query rejects non-whitelisted tables with HTTP 403
    for (const forbiddenTable of [
      "local_users",
      "local_license_state",
      "staff_members",
      "tv_pairing_codes",
      "sqlite_master",
      "venues; DROP TABLE venues;--",
    ]) {
      const res = await localQueryPost(
        new NextRequest("http://localhost:3000/api/local/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ table: forbiddenTable, operation: "select" }),
        }),
      );
      expect(res.status).toBe(403);
    }

    // Setup initial owner via /api/local/auth POST
    const setupRes = await localAuthPost(
      new NextRequest("http://localhost:3000/api/local/auth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "setup",
          venueName: "Cabina Norte",
          email: "cabina@norte.com",
          password: "password123",
        }),
      }),
    );
    expect(setupRes.status).toBe(200);
    const setupJson = (await setupRes.json()) as {
      ok: boolean;
      user: { id: string; venueId: string; venueSlug: string };
    };
    expect(setupJson.ok).toBe(true);
    expect(setupJson.user.venueSlug).toBe("cabina-norte");

    const setCookieHeader = setupRes.headers.get("set-cookie") || "";
    const cookieMatch = new RegExp(`${LOCAL_SESSION_COOKIE_NAME}=([^;]+)`).exec(setCookieHeader);
    expect(cookieMatch).not.toBeNull();
    const authCookie = `${LOCAL_SESSION_COOKIE_NAME}=${cookieMatch![1]}`;

    // Unauthenticated write to /api/local/query fails with 401
    const unauthWrite = await localQueryPost(
      new NextRequest("http://localhost:3000/api/local/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          table: "venue_settings",
          operation: "update",
          values: { proposals_enabled: false },
          filters: [{ kind: "eq", col: "venue_id", value: setupJson.user.venueId }],
        }),
      }),
    );
    expect(unauthWrite.status).toBe(401);

    // Unauthenticated privileged RPC fails with 401
    const unauthRpc = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fnName: "owner_open_night", params: {} }),
      }),
    );
    expect(unauthRpc.status).toBe(401);

    // Authenticated privileged RPC succeeds
    const openNightRes = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: authCookie,
        },
        body: JSON.stringify({ fnName: "owner_open_night", params: {} }),
      }),
    );
    expect(openNightRes.status).toBe(200);
    const openNightJson = (await openNightRes.json()) as {
      data: { nightId: string };
      error: unknown;
    };
    expect(openNightJson.error).toBeNull();
    expect(openNightJson.data.nightId).toBeTruthy();

    // Public guest/TV RPC remains callable without operator session
    const guestJoinRes = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-poneleplay-participant-id": "guest-phone-1",
        },
        body: JSON.stringify({
          fnName: "join_night",
          params: { p_venue_slug: "cabina-norte" },
        }),
      }),
    );
    expect(guestJoinRes.status).toBe(200);
    const guestJoinJson = (await guestJoinRes.json()) as {
      data: { participantId: string };
      error: unknown;
    };
    expect(guestJoinJson.error).toBeNull();
    expect(guestJoinJson.data.participantId).toBeTruthy();

    // Browser adapter round-trip over mocked fetch -> Next route handlers
    let clientCookieJar = "";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const absUrl = urlStr.startsWith("http") ? urlStr : `http://localhost:3000${urlStr}`;
      const headers = new Headers(init?.headers);
      if (clientCookieJar) {
        headers.set("cookie", clientCookieJar);
      }
      const nextReq = new NextRequest(absUrl, {
        method: init?.method || "GET",
        headers,
        body: init?.body,
      });

      let res: Response;
      if (absUrl.includes("/api/local/auth")) {
        if (nextReq.method === "GET") res = await localAuthGet(nextReq);
        else if (nextReq.method === "DELETE") res = await localAuthDelete(nextReq);
        else res = await localAuthPost(nextReq);
      } else if (absUrl.includes("/api/local/query")) {
        res = await localQueryPost(nextReq);
      } else if (absUrl.includes("/api/local/rpc")) {
        res = await localRpcPost(nextReq);
      } else if (absUrl.includes("/api/local/runtime-info")) {
        res = await localRuntimeInfoGet();
      } else {
        return new Response("Not Found", { status: 404 });
      }

      const setCookie = res.headers.get("set-cookie");
      if (setCookie) {
        if (setCookie.includes("Max-Age=0")) {
          clientCookieJar = "";
        } else {
          const match = new RegExp(`${LOCAL_SESSION_COOKIE_NAME}=([^;]*)`).exec(setCookie);
          if (match && match[1]) {
            clientCookieJar = `${LOCAL_SESSION_COOKIE_NAME}=${match[1]}`;
          }
        }
      }
      return res;
    }) as unknown as typeof fetch;

    const browserClient = createLocalBrowserClient();
    const authEvents: string[] = [];
    const { data: subData } = browserClient.auth.onAuthStateChange((event) => {
      authEvents.push(event);
    });

    const signInRes = await browserClient.auth.signInWithPassword({
      email: "cabina@norte.com",
      password: "password123",
    });
    expect(signInRes.error).toBeNull();
    expect(signInRes.data.user?.email).toBe("cabina@norte.com");

    const userRes = await browserClient.auth.getUser();
    expect(userRes.data.user?.id).toBe(setupJson.user.id);

    const venueQueryRes = await browserClient
      .from("venues")
      .select("id, slug, name")
      .eq("slug", "cabina-norte")
      .maybeSingle();
    expect(venueQueryRes.error).toBeNull();
    expect((venueQueryRes.data as { slug: string } | null)?.slug).toBe("cabina-norte");

    const rpcCodeRes = await browserClient.rpc("owner_generate_code", { p_credits: 5 });
    expect(rpcCodeRes.error).toBeNull();
    expect((rpcCodeRes.data as { code: string }).code).toBeTruthy();

    await browserClient.auth.signOut();
    subData.subscription.unsubscribe();

    const afterSignOut = await browserClient.auth.getUser();
    expect(afterSignOut.data.user).toBeNull();
    expect(authEvents).toContain("SIGNED_IN");
    expect(authEvents).toContain("SIGNED_OUT");

    // Runtime-info returns safe non-secret metadata
    const infoRes = await localRuntimeInfoGet();
    expect(infoRes.status).toBe(200);
    const infoJson = (await infoRes.json()) as {
      ok: boolean;
      runtime: string;
      setupCompleted: boolean;
      venue: { slug: string } | null;
    };
    expect(infoJson.ok).toBe(true);
    expect(infoJson.runtime).toBe("local");
    expect(infoJson.setupCompleted).toBe(true);
    expect(infoJson.venue?.slug).toBe("cabina-norte");

    // Staff RBAC + player_devices token_hash stripping + unknown RPC 403 + anonymous guest isolation
    const pairRes = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: authCookie },
        body: JSON.stringify({
          fnName: "owner_pair_player",
          params: { p_venue_id: setupJson.user.venueId, p_name: "TV Principal" },
        }),
      }),
    );
    expect(pairRes.status).toBe(200);

    // Unauthenticated read of player_devices fails with 401
    const unauthDevRead = await localQueryPost(
      new NextRequest("http://localhost:3000/api/local/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ table: "player_devices", operation: "select" }),
      }),
    );
    expect(unauthDevRead.status).toBe(401);

    // Authenticated owner read of player_devices strips token_hash
    const authDevRead = await localQueryPost(
      new NextRequest("http://localhost:3000/api/local/query", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: authCookie },
        body: JSON.stringify({ table: "player_devices", operation: "select" }),
      }),
    );
    expect(authDevRead.status).toBe(200);
    const devRows = (await authDevRead.json()) as { data: Array<Record<string, unknown>> };
    expect(devRows.data).toHaveLength(1);
    expect(devRows.data[0].token_hash).toBeUndefined();

    // Unknown RPC fails closed with 403
    const unknownRpcRes = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: authCookie },
        body: JSON.stringify({ fnName: "nonexistent_rpc", params: {} }),
      }),
    );
    expect(unknownRpcRes.status).toBe(403);

    // Create staff & test PIN auth + RBAC
    await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: authCookie },
        body: JSON.stringify({
          fnName: "owner_create_staff",
          params: { p_venue_id: setupJson.user.venueId, p_name: "Barra 1", p_pin: "654321" },
        }),
      }),
    );

    const staffLoginRes = await localAuthPost(
      new NextRequest("http://localhost:3000/api/local/auth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pin", pin: "654321" }),
      }),
    );
    expect(staffLoginRes.status).toBe(200);
    const staffSetCookie = staffLoginRes.headers.get("set-cookie") || "";
    const staffCookie = `${LOCAL_SESSION_COOKIE_NAME}=${new RegExp(`${LOCAL_SESSION_COOKIE_NAME}=([^;]*)`).exec(staffSetCookie)![1]}`;

    // Unauthenticated get_code_history must fail closed with 401 (no active code leaks to LAN guests)
    const unauthCodeHistory = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fnName: "get_code_history", params: {} }),
      }),
    );
    expect(unauthCodeHistory.status).toBe(401);

    // Authenticated owner get_code_history succeeds
    const ownerCodeHistory = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: authCookie },
        body: JSON.stringify({ fnName: "get_code_history", params: {} }),
      }),
    );
    expect(ownerCodeHistory.status).toBe(200);

    // Staff can generate a ticket code and view code history, but cannot create staff or write owner-only tables
    const staffCodeRes = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: staffCookie },
        body: JSON.stringify({ fnName: "owner_generate_code", params: { p_credits: 3 } }),
      }),
    );
    expect(staffCodeRes.status).toBe(200);
    expect(((await staffCodeRes.json()) as { data: { code: string } }).data.code).toBeTruthy();

    const staffCodeHistory = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: staffCookie },
        body: JSON.stringify({ fnName: "get_code_history", params: {} }),
      }),
    );
    expect(staffCodeHistory.status).toBe(200);

    const staffForbiddenRpc = await localRpcPost(
      new NextRequest("http://localhost:3000/api/local/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: staffCookie },
        body: JSON.stringify({
          fnName: "owner_create_staff",
          params: { p_venue_id: setupJson.user.venueId, p_name: "Hack", p_pin: "111111" },
        }),
      }),
    );
    expect(staffForbiddenRpc.status).toBe(403);

    for (const ownerOnlyTable of [
      "tracks",
      "venues",
      "venue_settings",
      "venue_playlists",
      "playlist_tracks",
      "fallback_tracks",
      "player_devices",
    ]) {
      const staffForbiddenWrite = await localQueryPost(
        new NextRequest("http://localhost:3000/api/local/query", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: staffCookie },
          body: JSON.stringify({
            table: ownerOnlyTable,
            operation: "update",
            values: { updated_at: new Date().toISOString() },
            filters: [{ kind: "eq", col: "id", value: "nonexistent" }],
          }),
        }),
      );
      expect(staffForbiddenWrite.status).toBe(403);
    }

    // Guest signInAnonymously() provides guest participant ID without granting operator access
    const guestClient = createLocalBrowserClient();
    const anonRes = await guestClient.auth.signInAnonymously();
    expect(anonRes.error).toBeNull();
    expect(anonRes.data.user.is_anonymous).toBe(true);
    expect((await guestClient.auth.getUser()).data.user).toBeNull();
    const guestJoin = await guestClient.rpc("join_night", { p_venue_slug: "cabina-norte" });
    expect(guestJoin.error).toBeNull();
    expect((guestJoin.data as { participantId: string }).participantId).toBeTruthy();
  });

  it("enforces brute-force lockout (429 RATE_LIMITED) on both email+password login and staff PIN login without staffId", async () => {
    process.env.PONELEPLAY_RUNTIME = "local";
    const db = getLocalDb();
    ensureDbSchemaReady(db);

    const setup = await setupInitialOwnerAndVenue(
      {
        venueName: "Bar Seguridad",
        email: "seguridad@bar.com",
        password: "valid-password-123",
      },
      db,
    );

    executeLocalRpc(
      db,
      "owner_create_staff",
      { p_venue_id: setup.venueId, p_name: "Mozo Turno", p_pin: "135790" },
      { ownerId: setup.userId },
    );

    // 1. Email + password brute-force lockout (5 failures -> 429 RATE_LIMITED even for correct password)
    for (let i = 0; i < 5; i += 1) {
      const res = await localAuthPost(
        new NextRequest("http://localhost:3000/api/local/auth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "login",
            email: "seguridad@bar.com",
            password: "wrong-password",
          }),
        }),
      );
      expect(res.status).toBe(401);
    }

    const lockedEmailRes = await localAuthPost(
      new NextRequest("http://localhost:3000/api/local/auth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "login",
          email: "seguridad@bar.com",
          password: "valid-password-123",
        }),
      }),
    );
    expect(lockedEmailRes.status).toBe(429);
    const lockedEmailJson = (await lockedEmailRes.json()) as { ok: boolean; code: string };
    expect(lockedEmailJson.ok).toBe(false);
    expect(lockedEmailJson.code).toBe("RATE_LIMITED");

    const directLockedEmail = await loginWithEmailPassword(
      "seguridad@bar.com",
      "valid-password-123",
      db,
    );
    expect(directLockedEmail.ok).toBe(false);
    if (!directLockedEmail.ok) {
      expect(directLockedEmail.code).toBe("RATE_LIMITED");
    }

    // 2. Staff PIN brute-force rate limit when staffId is omitted (5 failures -> 429 RATE_LIMITED)
    for (let i = 0; i < 5; i += 1) {
      const res = await localAuthPost(
        new NextRequest("http://localhost:3000/api/local/auth", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "192.168.1.50" },
          body: JSON.stringify({ action: "pin", pin: `00000${i}` }),
        }),
      );
      expect(res.status).toBe(401);
    }

    const lockedPinRes = await localAuthPost(
      new NextRequest("http://localhost:3000/api/local/auth", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "192.168.1.50" },
        body: JSON.stringify({ action: "pin", pin: "135790" }),
      }),
    );
    expect(lockedPinRes.status).toBe(429);
    const lockedPinJson = (await lockedPinRes.json()) as { ok: boolean; code: string };
    expect(lockedPinJson.ok).toBe(false);
    expect(lockedPinJson.code).toBe("RATE_LIMITED");

    // Even direct loginWithPin (or IP header rotation for same venue) cannot bypass venue-wide throttle indefinitely
    for (let i = 0; i < 10; i += 1) {
      await loginWithPin("999999", { venueId: setup.venueId }, db);
    }
    const venueLockedPin = await loginWithPin("135790", { venueId: setup.venueId }, db);
    expect(venueLockedPin.ok).toBe(false);
    if (!venueLockedPin.ok) {
      expect(venueLockedPin.code).toBe("RATE_LIMITED");
    }
  });

  it("browser-safe and Edge-safe modules contain zero node:* imports", () => {
    const repoRoot = path.resolve(__dirname, "../../../..");
    const filesToCheck = [
      "src/lib/local/db/browser-adapter.ts",
      "src/lib/api/supabase/browser.ts",
      "src/lib/api/env.ts",
      "src/middleware.ts",
    ];
    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      expect(content).not.toMatch(/from\s+["']node:/);
      expect(content).not.toMatch(/require\(\s*["']node:/);
    }
  });

  it("createBrowserSupabase() detects globalThis.__PONELEPLAY_RUNTIME__ === 'local' when NEXT_PUBLIC env is not inlined", () => {
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    (globalThis as { __PONELEPLAY_RUNTIME__?: unknown }).__PONELEPLAY_RUNTIME__ = "local";

    const injectedLocalBrowser = createBrowserSupabase() as unknown as Record<string, unknown>;
    expect(injectedLocalBrowser.supabaseUrl).toBeUndefined();
    expect(typeof injectedLocalBrowser.from).toBe("function");

    // Explicit PONELEPLAY_RUNTIME="cloud" still overrides window/global marker on server
    process.env.PONELEPLAY_RUNTIME = "cloud";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key-cloud";
    const cloudOverride = createBrowserSupabase() as unknown as Record<string, unknown>;
    expect(cloudOverride.supabaseUrl).toBe("https://example.supabase.co");
  });

  it("POST /api/local/upload enforces 404/401/403/400, saves MP3 via saveLocalMediaFile, and wires browser-adapter storage upload", async () => {
    const uploadMod = (await import("../../../app/api/local/upload/route")) as {
      POST: (req: NextRequest) => Promise<Response>;
    };

    // 1. 404 when !isLocalRuntime()
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    const r404 = await uploadMod.POST(
      new NextRequest("http://localhost:3000/api/local/upload", { method: "POST" }),
    );
    expect(r404.status).toBe(404);

    // 2. Setup owner + staff in local mode
    process.env.PONELEPLAY_RUNTIME = "local";
    const db = getLocalDb();
    ensureDbSchemaReady(db);
    const setup = await setupInitialOwnerAndVenue(
      { venueName: "Bar Upload", email: "owner@upload.local", password: "password123" },
      db,
    );
    const staffRes = executeLocalRpc(
      db,
      "owner_create_staff",
      { p_venue_id: setup.venueId, p_name: "Mozo Upload", p_pin: "778899" },
      { ownerId: setup.userId },
    );
    const staffId = (staffRes.data as { staffId: string }).staffId;

    const ownerToken = signSessionToken({
      userId: setup.userId,
      venueId: setup.venueId,
      role: "owner",
      email: setup.email,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const staffToken = signSessionToken({
      userId: staffId,
      venueId: setup.venueId,
      role: "staff",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const ownerCookie = `${LOCAL_SESSION_COOKIE_NAME}=${ownerToken}`;
    const staffCookie = `${LOCAL_SESSION_COOKIE_NAME}=${staffToken}`;

    // 401 unauthenticated
    const unauthForm = new FormData();
    unauthForm.append("file", new File([Buffer.from("ID3test")], "track.mp3", { type: "audio/mpeg" }));
    const r401 = await uploadMod.POST(
      new NextRequest("http://localhost:3000/api/local/upload", {
        method: "POST",
        body: unauthForm,
      }),
    );
    expect(r401.status).toBe(401);

    // 403 staff
    const staffForm = new FormData();
    staffForm.append("file", new File([Buffer.from("ID3test")], "track.mp3", { type: "audio/mpeg" }));
    const r403 = await uploadMod.POST(
      new NextRequest("http://localhost:3000/api/local/upload", {
        method: "POST",
        headers: { cookie: staffCookie },
        body: staffForm,
      }),
    );
    expect(r403.status).toBe(403);

    // 400 invalid extension / spoofed HTML
    const badExtForm = new FormData();
    badExtForm.append("file", new File([Buffer.from("MZ...")], "evil.exe", { type: "application/octet-stream" }));
    const r400Ext = await uploadMod.POST(
      new NextRequest("http://localhost:3000/api/local/upload", {
        method: "POST",
        headers: { cookie: ownerCookie },
        body: badExtForm,
      }),
    );
    expect(r400Ext.status).toBe(400);

    const htmlForm = new FormData();
    htmlForm.append("file", new File([Buffer.from("<!doctype html><html></html>")], "fake.mp3", { type: "audio/mpeg" }));
    const r400Html = await uploadMod.POST(
      new NextRequest("http://localhost:3000/api/local/upload", {
        method: "POST",
        headers: { cookie: ownerCookie },
        body: htmlForm,
      }),
    );
    expect(r400Html.status).toBe(400);

    // 3. Wire browser-adapter .storage.from("track-audio").upload() -> POST /api/local/upload -> /api/audio
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const absUrl = urlStr.startsWith("http") ? urlStr : `http://localhost:3000${urlStr}`;
      const headers = new Headers(init?.headers);
      headers.set("cookie", ownerCookie);
      const req = new NextRequest(absUrl, {
        method: init?.method || "GET",
        headers,
        body: init?.body,
      });
      if (absUrl.includes("/api/local/upload")) return uploadMod.POST(req);
      if (absUrl.includes("/api/local/query")) return localQueryPost(req);
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const browserClient = createLocalBrowserClient();
    const mp3Bytes = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00AUDIO_FRAME_BYTES");
    const uploadRes = await browserClient.storage
      .from("track-audio")
      .upload(`${setup.venueId}/abc123.mp3`, new File([mp3Bytes], "abc123.mp3", { type: "audio/mpeg" }), {
        contentType: "audio/mpeg",
      });
    expect(uploadRes.error).toBeNull();
    expect(uploadRes.data?.path).toMatch(/^tracks\/.+\.mp3$/);

    // Insert track row and stream back via /api/audio
    const storedPath = uploadRes.data!.path;
    const insertRes = await browserClient
      .from("tracks")
      .insert({
        venue_id: setup.venueId,
        source: "upload",
        title: "Local MP3",
        artist: "DJ Local",
        storage_path: storedPath,
        dedupe_key: "file:abc123",
        status: "active",
      })
      .select()
      .single();
    expect(insertRes.error).toBeNull();
    const trackId = (insertRes.data as { id: string }).id;

    const audioRes = await audioGet(
      new NextRequest(`http://localhost:3000/api/audio?trackId=${encodeURIComponent(trackId)}`, {
        headers: { range: "bytes=0-9" },
      }),
    );
    expect(audioRes.status).toBe(206);
    expect(Buffer.from(await audioRes.arrayBuffer()).equals(mp3Bytes.subarray(0, 10))).toBe(true);
  });

  it("POST /api/auth/register-owner routes cleanly in local mode (200 + session cookie on first setup, 409 when already initialized)", async () => {
    process.env.PONELEPLAY_RUNTIME = "local";

    const firstRes = await registerOwnerPost(
      new NextRequest("http://localhost:3000/api/auth/register-owner", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "first@localbar.com",
          password: "password123",
          venueName: "Primer Bar",
          slug: "primer-bar",
          venueType: "party",
        }),
      }),
    );
    expect(firstRes.status).toBe(200);
    const firstJson = (await firstRes.json()) as { ok: boolean; slug: string; venueId: string };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.slug).toBe("primer-bar");
    expect(firstRes.headers.get("set-cookie")).toContain(LOCAL_SESSION_COOKIE_NAME);

    // Second registration fails cleanly with 409 instead of calling Supabase auth.admin
    const secondRes = await registerOwnerPost(
      new NextRequest("http://localhost:3000/api/auth/register-owner", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "second@localbar.com",
          password: "password123",
          venueName: "Segundo Bar",
          slug: "segundo-bar",
        }),
      }),
    );
    expect(secondRes.status).toBe(409);
  });

  it("/api/tv/[slug] and /api/tv/pair emit http LAN URLs, null cloudWsUrl, /panel/login pair QR, and enforce operator auth + maxTvs on confirm", async () => {
    process.env.PONELEPLAY_RUNTIME = "local";
    process.env.PORT = "3004";
    process.env.PONELEPLAY_LAN_PORT = "3004";
    process.env.PONELEPLAY_LAN_IP = "192.168.1.55";

    const db = getLocalDb();
    ensureDbSchemaReady(db);
    initializeTrialIfNeeded(db, getMachineId());
    registerLocalLicensePolicyHook();

    const setup = await setupInitialOwnerAndVenue(
      { venueName: "Salon LAN", email: "owner@salonlan.local", password: "password123" },
      db,
    );
    const ownerToken = signSessionToken({
      userId: setup.userId,
      venueId: setup.venueId,
      role: "owner",
      email: setup.email,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const ownerCookie = `${LOCAL_SESSION_COOKIE_NAME}=${ownerToken}`;

    // 1. /api/tv/[slug] with localhost Host rewrites to http://192.168.1.55:3004 & sets cloudWsUrl: null, lanPort: 3004
    const feedRes = await tvFeedGet(
      new NextRequest("http://127.0.0.1:3004/api/tv/salon-lan?internalSync=1", {
        headers: { host: "127.0.0.1:3004" },
      }),
      { params: Promise.resolve({ slug: "salon-lan" }) },
    );
    expect(feedRes.status).toBe(200);
    const feedJson = (await feedRes.json()) as {
      ok: boolean;
      clientUrl: string;
      syncConfig: { cloudWsUrl: string | null; lanPort: number };
    };
    expect(feedJson.ok).toBe(true);
    expect(feedJson.clientUrl).toBe("http://192.168.1.55:3004/p/salon-lan");
    expect(feedJson.syncConfig).toEqual({ cloudWsUrl: null, lanPort: 3004 });

    // 2. Unassigned /api/tv/pair request returns http://.../panel/login?pair_code=...
    const reqPairRes = await tvPairPost(
      new NextRequest("http://localhost:3004/api/tv/pair", {
        method: "POST",
        headers: { "content-type": "application/json", host: "localhost:3004" },
        body: JSON.stringify({ action: "request", slug: "", deviceName: "TV Hall" }),
      }),
    );
    expect(reqPairRes.status).toBe(200);
    const reqPairJson = (await reqPairRes.json()) as { ok: boolean; code: string; pairUrl: string };
    expect(reqPairJson.ok).toBe(true);
    expect(reqPairJson.pairUrl).toBe(
      `http://192.168.1.55:3004/panel/login?pair_code=${reqPairJson.code}`,
    );

    // 3. Unauthenticated confirm in local mode fails closed with 401
    const unauthConfirm = await tvPairPost(
      new NextRequest("http://127.0.0.1:3004/api/tv/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm", slug: "salon-lan", code: reqPairJson.code }),
      }),
    );
    expect(unauthConfirm.status).toBe(401);

    // 4. First TV confirm succeeds with owner session
    const okConfirm = await tvPairPost(
      new NextRequest("http://127.0.0.1:3004/api/tv/pair", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ action: "confirm", slug: "salon-lan", code: reqPairJson.code }),
      }),
    );
    expect(okConfirm.status).toBe(200);

    // 5. Second TV confirm enforces trial_7d maxTvs = 1 (403 LICENSE_LIMIT_TV)
    const reqPair2Res = await tvPairPost(
      new NextRequest("http://192.168.1.55:3004/api/tv/pair", {
        method: "POST",
        headers: { "content-type": "application/json", host: "192.168.1.55:3004" },
        body: JSON.stringify({ action: "request", slug: "salon-lan", deviceName: "TV 2" }),
      }),
    );
    const reqPair2Json = (await reqPair2Res.json()) as { code: string; pairUrl: string };
    expect(reqPair2Json.pairUrl).toBe(
      `http://192.168.1.55:3004/panel/salon-lan?pair_code=${reqPair2Json.code}`,
    );

    const limitConfirm = await tvPairPost(
      new NextRequest("http://192.168.1.55:3004/api/tv/pair", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ action: "confirm", slug: "salon-lan", code: reqPair2Json.code }),
      }),
    );
    expect(limitConfirm.status).toBe(403);
    const limitJson = (await limitConfirm.json()) as { ok: boolean; error: string; code?: string };
    expect(limitJson.ok).toBe(false);
    expect(limitJson.code || limitJson.error).toContain("LICENSE_LIMIT_TV");
  });
});

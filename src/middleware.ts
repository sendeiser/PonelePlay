import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import type { Database } from "./lib/database.types";

const DEFAULT_SUPABASE_URL = "https://kbeljbnrnyxfjwmdpaew.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtiZWxqYm5ybnl4Zmp3bWRwYWV3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM0NjQ4MDgsImV4cCI6MjEwOTA0MDgwOH0.ykyPCpxUy9_Dqyx5PdgsdK1gYjuat82v-zMTGDrjxJU";

const LOCAL_SESSION_COOKIE_NAME = "poneleplay_local_session";

function isLocalEdgeRuntime(): boolean {
  if (process.env.PONELEPLAY_RUNTIME !== undefined) {
    return process.env.PONELEPLAY_RUNTIME === "local";
  }
  return process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME === "local";
}

function decodeBase64UrlToBytes(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !/^[A-Za-z0-9\-_]+$/.test(input)) {
    return null;
  }
  try {
    const padded =
      input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function verifyLocalSessionCookieEdge(
  token: string | undefined,
  secret: string | undefined,
): Promise<boolean> {
  if (!token || !secret) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;

  const [encodedPayload, encodedSig] = parts;
  if (!encodedPayload || !encodedSig) return false;

  const payloadBytes = decodeBase64UrlToBytes(encodedPayload);
  const sigBytes = decodeBase64UrlToBytes(encodedSig);
  if (!payloadBytes || !sigBytes || sigBytes.length !== 32) {
    return false;
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return false;

  try {
    const encoder = new TextEncoder();
    const key = await subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const isValidSig = await subtle.verify("HMAC", key, sigBytes, encoder.encode(encodedPayload));
    if (!isValidSig) return false;

    const jsonStr = new TextDecoder().decode(payloadBytes);
    const parsed = JSON.parse(jsonStr) as {
      userId?: unknown;
      venueId?: unknown;
      role?: unknown;
      exp?: unknown;
    };

    if (
      typeof parsed?.userId !== "string" ||
      !parsed.userId ||
      typeof parsed?.venueId !== "string" ||
      !parsed.venueId ||
      (parsed.role !== "owner" && parsed.role !== "staff") ||
      typeof parsed?.exp !== "number" ||
      !Number.isFinite(parsed.exp)
    ) {
      return false;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    return parsed.exp > nowSec;
  } catch {
    return false;
  }
}

// In-memory cache for recently verified tokens to eliminate redundant auth network calls during page transitions
const verifiedTokens = new Map<string, number>();

function isTokenRecentlyVerified(tokenKey: string): boolean {
  if (!tokenKey) return false;
  const expiresAt = verifiedTokens.get(tokenKey);
  if (!expiresAt) return false;
  if (Date.now() > expiresAt) {
    verifiedTokens.delete(tokenKey);
    return false;
  }
  return true;
}

function markTokenVerified(tokenKey: string) {
  if (!tokenKey) return;
  if (verifiedTokens.size > 200) {
    verifiedTokens.clear();
  }
  verifiedTokens.set(tokenKey, Date.now() + 30_000); // 30s TTL
}

export async function middleware(request: NextRequest) {
  const response = NextResponse.next({ request });

  if (
    isLocalEdgeRuntime() &&
    (request.nextUrl.pathname === "/login" || request.nextUrl.pathname === "/signup")
  ) {
    const loginUrl = new URL("/panel/login", request.url);
    const pairCode = request.nextUrl.searchParams.get("pair_code");
    const nextParam = request.nextUrl.searchParams.get("next");
    if (pairCode) loginUrl.searchParams.set("pair_code", pairCode);
    if (nextParam) loginUrl.searchParams.set("next", nextParam);
    return NextResponse.redirect(loginUrl);
  }

  if (request.nextUrl.pathname.startsWith("/panel")) {
    if (isLocalEdgeRuntime()) {
      if (
        request.nextUrl.pathname === "/panel/login" ||
        request.nextUrl.pathname.startsWith("/panel/login/")
      ) {
        return response;
      }

      const token = request.cookies.get(LOCAL_SESSION_COOKIE_NAME)?.value;
      const valid = await verifyLocalSessionCookieEdge(
        token,
        process.env.PONELEPLAY_SESSION_SECRET?.trim(),
      );

      if (!valid) {
        const loginUrl = new URL("/panel/login", request.url);
        loginUrl.searchParams.set("next", request.nextUrl.pathname);
        return NextResponse.redirect(loginUrl);
      }

      return response;
    }

    const cookies = request.cookies.getAll();
    const authCookies = cookies.filter((c) => c.name.includes("-auth-token"));

    // 1. Fast path: If there are no auth cookies at all, redirect immediately (0ms)
    if (authCookies.length === 0) {
      const loginUrl = new URL("/login", request.url);
      loginUrl.searchParams.set("next", request.nextUrl.pathname);
      return NextResponse.redirect(loginUrl);
    }

    // 2. Fast path: If this session token was verified in the last 30s, skip remote network call
    const tokenKey = authCookies.map((c) => `${c.name}=${c.value.slice(-32)}`).join(";");
    if (isTokenRecentlyVerified(tokenKey)) {
      return response;
    }

    // 3. Verify session with Supabase
    const supabase = createServerClient<Database>(
      process.env.NEXT_PUBLIC_SUPABASE_URL || DEFAULT_SUPABASE_URL,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY,
      {
        cookies: {
          getAll: () => request.cookies.getAll(),
          setAll: (cookiesToSet) => {
            cookiesToSet.forEach(({ name, value, options }) => {
              request.cookies.set(name, value);
              response.cookies.set(name, value, options);
            });
          },
        },
      },
    );

    const { data } = await supabase.auth.getUser();
    if (!data.user) {
      const loginUrl = new URL("/login", request.url);
      loginUrl.searchParams.set("next", request.nextUrl.pathname);
      return NextResponse.redirect(loginUrl);
    }

    markTokenVerified(tokenKey);
  }

  return response;
}

export const config = {
  matcher: ["/panel/:path*", "/login", "/signup"],
};

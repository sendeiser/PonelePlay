import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getLocalDataDir } from "../runtime";

export const LOCAL_SESSION_COOKIE_NAME = "poneleplay_local_session";
export const LOCAL_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export interface LocalSessionPayload {
  userId: string;
  venueId: string;
  role: "owner" | "staff";
  email?: string;
  name?: string;
  iat?: number;
  exp: number;
}

const SECRET_FILE_NAME = "session.secret";

/**
 * Returns the HMAC-SHA256 session secret. Checks `process.env.PONELEPLAY_SESSION_SECRET` first;
 * if unset, reads or generates `<dataDir>/session.secret` (64 hex chars) and exports it to
 * `process.env.PONELEPLAY_SESSION_SECRET` so Node and Edge middleware share it.
 */
export function getSessionSecret(): string {
  const configured = process.env.PONELEPLAY_SESSION_SECRET?.trim();
  if (configured) {
    return configured;
  }

  const dataDir = getLocalDataDir();
  const secretPath = path.join(dataDir, SECRET_FILE_NAME);

  if (fs.existsSync(secretPath)) {
    const existing = fs.readFileSync(secretPath, "utf8").trim();
    if (existing.length >= 32) {
      process.env.PONELEPLAY_SESSION_SECRET = existing;
      return existing;
    }
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const generated = crypto.randomBytes(32).toString("hex");
  const tmpPath = `${secretPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${generated}\n`, { encoding: "utf8", mode: 0o600 });

  try {
    if (!fs.existsSync(secretPath)) {
      fs.renameSync(tmpPath, secretPath);
    } else {
      fs.unlinkSync(tmpPath);
    }
  } catch {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  const persisted = fs.existsSync(secretPath)
    ? fs.readFileSync(secretPath, "utf8").trim()
    : generated;
  const finalSecret = persisted.length >= 32 ? persisted : generated;
  process.env.PONELEPLAY_SESSION_SECRET = finalSecret;
  return finalSecret;
}

/**
 * Builds a complete `LocalSessionPayload` with default `iat` and 7-day `exp`.
 */
export function createSessionPayload(input: {
  userId: string;
  venueId: string;
  role: "owner" | "staff";
  email?: string;
  name?: string;
  ttlSeconds?: number;
}): LocalSessionPayload {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = input.ttlSeconds ?? LOCAL_SESSION_TTL_SECONDS;
  return {
    userId: input.userId,
    venueId: input.venueId,
    role: input.role,
    ...(input.email ? { email: input.email } : {}),
    ...(input.name ? { name: input.name } : {}),
    iat: nowSec,
    exp: nowSec + ttl,
  };
}

/**
 * Signs a session payload using HMAC-SHA256 in `<base64urlPayload>.<base64urlSignature>` format.
 */
export function signSessionToken(payload: LocalSessionPayload): string {
  const secret = getSessionSecret();
  const normalized: LocalSessionPayload = {
    ...payload,
    iat: payload.iat ?? Math.floor(Date.now() / 1000),
  };
  const encodedPayload = Buffer.from(JSON.stringify(normalized), "utf8").toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(encodedPayload)
    .digest()
    .toString("base64url");
  return `${encodedPayload}.${signature}`;
}

/**
 * Verifies an HMAC-SHA256 session token and checks expiration (`exp`). Returns null if invalid or expired.
 */
export function verifySessionToken(token: string): LocalSessionPayload | null {
  if (typeof token !== "string" || !token) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 2) {
    return null;
  }

  const [encodedPayload, encodedSig] = parts;
  if (!encodedPayload || !encodedSig) {
    return null;
  }

  const secret = getSessionSecret();
  const expectedSig = crypto.createHmac("sha256", secret).update(encodedPayload).digest();

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(encodedSig, "base64url");
  } catch {
    return null;
  }

  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as Partial<LocalSessionPayload>;

    if (
      typeof parsed.userId !== "string" ||
      !parsed.userId ||
      typeof parsed.venueId !== "string" ||
      !parsed.venueId ||
      (parsed.role !== "owner" && parsed.role !== "staff") ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (parsed.exp <= nowSec) {
      return null;
    }

    return {
      userId: parsed.userId,
      venueId: parsed.venueId,
      role: parsed.role,
      ...(typeof parsed.email === "string" ? { email: parsed.email } : {}),
      ...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
      ...(typeof parsed.iat === "number" ? { iat: parsed.iat } : {}),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const segments = cookieHeader.split(";");
  for (const segment of segments) {
    const eqIdx = segment.indexOf("=");
    if (eqIdx <= 0) continue;
    const cookieName = segment.slice(0, eqIdx).trim();
    if (cookieName === name) {
      const rawVal = segment.slice(eqIdx + 1).trim();
      try {
        return decodeURIComponent(rawVal);
      } catch {
        return rawVal;
      }
    }
  }
  return null;
}

/**
 * Extracts and verifies the `poneleplay_local_session` cookie from a NextRequest or standard Request.
 */
export function getLocalSessionFromRequest(
  req: Pick<Request, "headers"> & {
    cookies?: { get: (name: string) => { value: string } | undefined };
  },
): LocalSessionPayload | null {
  const fromStore = req.cookies?.get(LOCAL_SESSION_COOKIE_NAME)?.value;
  const rawToken = fromStore ?? extractCookieValue(req.headers.get("cookie"), LOCAL_SESSION_COOKIE_NAME);
  if (!rawToken) {
    return null;
  }
  return verifySessionToken(rawToken);
}

import crypto from "node:crypto";

const SCRYPT_PREFIX = "scrypt";
const SALT_BYTES = 16;
const DEFAULT_KEYLEN = 64;
const SCRYPT_OPTIONS: crypto.ScryptOptions = {
  N: 16384,
  r: 8,
  p: 1,
};

/**
 * Hashes a plain-text password or PIN using salted scrypt (`scrypt:<saltHex>:<derivedHex>`).
 */
export function hashPassword(plain: string): string {
  if (typeof plain !== "string" || plain.length === 0) {
    throw new Error("Password must be a non-empty string");
  }
  const salt = crypto.randomBytes(SALT_BYTES).toString("hex");
  const derived = crypto.scryptSync(plain, salt, DEFAULT_KEYLEN, SCRYPT_OPTIONS).toString("hex");
  return `${SCRYPT_PREFIX}:${salt}:${derived}`;
}

/**
 * Verifies a plain-text password or PIN against a stored `scrypt:<saltHex>:<derivedHex>` hash
 * using constant-time comparison (`crypto.timingSafeEqual`).
 */
export function verifyPassword(plain: string, stored: string): boolean {
  if (typeof plain !== "string" || plain.length === 0 || typeof stored !== "string") {
    return false;
  }

  const parts = stored.split(":");
  if (parts.length !== 3) {
    return false;
  }

  const [prefix, salt, expectedHex] = parts;
  if (
    prefix !== SCRYPT_PREFIX ||
    !salt ||
    !expectedHex ||
    expectedHex.length % 2 !== 0 ||
    !/^[a-f0-9]+$/i.test(expectedHex)
  ) {
    return false;
  }

  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (expectedBuf.length === 0) {
    return false;
  }

  try {
    const derivedBuf = crypto.scryptSync(plain, salt, expectedBuf.length, SCRYPT_OPTIONS);
    if (derivedBuf.length !== expectedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

import crypto from "node:crypto";
import {
  getLicensePublicKeyPem,
  LICENSE_KEY_PREFIX,
  type LicenseLimits,
} from "./constants";

export interface LicenseTokenPayload {
  v?: number;
  licenseId?: string;
  machineId: string;
  plan: string;
  issuedAt?: number | null;
  expiresAt: number | null;
  limits: LicenseLimits;
}

export type LicenseVerificationErrorCode =
  | "INVALID_FORMAT"
  | "INVALID_SIGNATURE"
  | "INVALID_PAYLOAD"
  | "MACHINE_MISMATCH"
  | "LICENSE_EXPIRED";

export type VerifiedLicenseResult =
  | {
      valid: true;
      status: "active";
      plan: string;
      machineId: string;
      issuedAt: number | null;
      expiresAt: number | null;
      limits: LicenseLimits;
      payload: LicenseTokenPayload;
    }
  | {
      valid: false;
      status: "expired";
      code: "LICENSE_EXPIRED";
      error: string;
      plan: string;
      machineId: string;
      issuedAt: number | null;
      expiresAt: number;
      limits: LicenseLimits;
    }
  | {
      valid: false;
      status: "invalid";
      code: Exclude<LicenseVerificationErrorCode, "LICENSE_EXPIRED">;
      error: string;
    };

const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const ED25519_SIGNATURE_BYTES = 64;

/**
 * Canonical signing input for `PPL1.<payload_b64url>.<sig_b64url>` tokens:
 * the UTF-8 bytes of `PPL1.<payload_b64url>`.
 */
export function formatLicenseSigningInput(payloadB64Url: string): Buffer {
  return Buffer.from(`${LICENSE_KEY_PREFIX}.${payloadB64Url}`, "utf8");
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Verifies an offline Ed25519 license key (`PPL1.<payload_b64url>.<sig_b64url>`)
 * against the target `machineId`, public key PEM, and current timestamp.
 */
export function verifyLicenseKey(
  key: string,
  machineId: string,
  publicKeyPem?: string,
  nowMs: number = Date.now(),
): VerifiedLicenseResult {
  if (typeof key !== "string") {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_FORMAT",
      error: "Formato de clave de licencia inválido.",
    };
  }

  const trimmedKey = key.trim();
  const parts = trimmedKey.split(".");
  if (parts.length !== 3 || parts[0] !== LICENSE_KEY_PREFIX || !parts[1] || !parts[2]) {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_FORMAT",
      error: "Formato de clave de licencia inválido.",
    };
  }

  const [, payloadB64Url, sigB64Url] = parts;
  if (!B64URL_RE.test(payloadB64Url) || !B64URL_RE.test(sigB64Url)) {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_SIGNATURE",
      error: "Firma criptográfica de licencia inválida.",
    };
  }

  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(sigB64Url, "base64url");
  } catch {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_SIGNATURE",
      error: "Firma criptográfica de licencia inválida.",
    };
  }

  // Enforce exact 64-byte Ed25519 signature and canonical base64url encoding (including padding bits)
  if (
    sigBytes.length !== ED25519_SIGNATURE_BYTES ||
    sigBytes.toString("base64url") !== sigB64Url
  ) {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_SIGNATURE",
      error: "Firma criptográfica de licencia inválida.",
    };
  }

  const resolvedPem = (publicKeyPem ?? getLicensePublicKeyPem()).trim();
  let signatureValid = false;
  try {
    const keyObj = crypto.createPublicKey(resolvedPem);
    if (keyObj.asymmetricKeyType !== "ed25519") {
      return {
        valid: false,
        status: "invalid",
        code: "INVALID_SIGNATURE",
        error: "Clave pública de licencia inválida.",
      };
    }
    signatureValid = crypto.verify(
      null,
      formatLicenseSigningInput(payloadB64Url),
      keyObj,
      sigBytes,
    );
  } catch {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_SIGNATURE",
      error: "Firma criptográfica de licencia inválida.",
    };
  }

  if (!signatureValid) {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_SIGNATURE",
      error: "Firma criptográfica de licencia inválida.",
    };
  }

  let rawPayload: unknown;
  try {
    const jsonText = Buffer.from(payloadB64Url, "base64url").toString("utf8");
    rawPayload = JSON.parse(jsonText);
  } catch {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_PAYLOAD",
      error: "El payload de la licencia no es JSON válido.",
    };
  }

  if (!isPlainObject(rawPayload)) {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_PAYLOAD",
      error: "El payload de la licencia tiene un formato inválido.",
    };
  }

  const plan = typeof rawPayload.plan === "string" ? rawPayload.plan.trim() : "";
  const tokenMachineId =
    typeof rawPayload.machineId === "string" ? rawPayload.machineId.trim() : "";
  const rawLimits = rawPayload.limits;

  if (!plan || !tokenMachineId || !isPlainObject(rawLimits)) {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_PAYLOAD",
      error: "Faltan campos obligatorios en el payload de la licencia.",
    };
  }

  const maxTvs = Number(rawLimits.maxTvs);
  const maxGuests = Number(rawLimits.maxGuests);
  if (
    !Number.isInteger(maxTvs) ||
    maxTvs < 1 ||
    !Number.isInteger(maxGuests) ||
    maxGuests < 1
  ) {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_PAYLOAD",
      error: "Los límites de la licencia son inválidos.",
    };
  }

  const rawExpiresAt = rawPayload.expiresAt;
  let expiresAt: number | null;
  if (rawExpiresAt === null || rawExpiresAt === undefined) {
    if (plan !== "lifetime") {
      return {
        valid: false,
        status: "invalid",
        code: "INVALID_PAYLOAD",
        error: "La licencia temporal requiere fecha de expiración.",
      };
    }
    expiresAt = null;
  } else if (typeof rawExpiresAt === "number" && Number.isFinite(rawExpiresAt)) {
    expiresAt = rawExpiresAt;
  } else {
    return {
      valid: false,
      status: "invalid",
      code: "INVALID_PAYLOAD",
      error: "La fecha de expiración de la licencia es inválida.",
    };
  }

  const issuedAt =
    typeof rawPayload.issuedAt === "number" && Number.isFinite(rawPayload.issuedAt)
      ? rawPayload.issuedAt
      : null;

  const normalizedMachineId = typeof machineId === "string" ? machineId.trim().toLowerCase() : "";
  if (!normalizedMachineId || !timingSafeStringEqual(tokenMachineId.toLowerCase(), normalizedMachineId)) {
    return {
      valid: false,
      status: "invalid",
      code: "MACHINE_MISMATCH",
      error: "La clave de licencia pertenece a otro equipo.",
    };
  }

  const limits: LicenseLimits = { maxTvs, maxGuests };

  if (expiresAt !== null && nowMs > expiresAt) {
    return {
      valid: false,
      status: "expired",
      code: "LICENSE_EXPIRED",
      error: "La licencia ha expirado.",
      plan,
      machineId: tokenMachineId,
      issuedAt,
      expiresAt,
      limits,
    };
  }

  const payload: LicenseTokenPayload = {
    ...(typeof rawPayload.v === "number" ? { v: rawPayload.v } : {}),
    ...(typeof rawPayload.licenseId === "string" ? { licenseId: rawPayload.licenseId } : {}),
    machineId: tokenMachineId,
    plan,
    issuedAt,
    expiresAt,
    limits,
  };

  return {
    valid: true,
    status: "active",
    plan,
    machineId: tokenMachineId,
    issuedAt,
    expiresAt,
    limits,
    payload,
  };
}

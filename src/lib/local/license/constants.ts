export type LicensePlan = "trial_7d" | "monthly" | "lifetime";

export interface LicenseLimits {
  maxTvs: number;
  maxGuests: number;
}

export const LICENSE_KEY_PREFIX = "PPL1" as const;

export const TRIAL_7D_LIMITS: Readonly<LicenseLimits> = Object.freeze({
  maxTvs: 1,
  maxGuests: 15,
});

export const TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export const CLOCK_ROLLBACK_TOLERANCE_MS = 300_000;

/**
 * Embedded Ed25519 SPKI public key PEM used for offline PPL1 license verification.
 * Replace with the production release public key before packaging, or override via
 * `PONELEPLAY_LICENSE_PUBKEY_PEM` in tests/staging.
 */
export const EMBEDDED_PUBLIC_KEY_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEAwfFVbfmtzbt3HUWiFZesJWokwmCil1SKKGgJCM+HODE=",
  "-----END PUBLIC KEY-----",
].join("\n");

/**
 * Returns the active Ed25519 SPKI public key PEM, honoring `PONELEPLAY_LICENSE_PUBKEY_PEM`
 * if configured and otherwise falling back to `EMBEDDED_PUBLIC_KEY_PEM`.
 */
export function getLicensePublicKeyPem(): string {
  const configured = process.env.PONELEPLAY_LICENSE_PUBKEY_PEM?.trim();
  if (configured) {
    return configured.replace(/\\n/g, "\n");
  }
  return EMBEDDED_PUBLIC_KEY_PEM;
}

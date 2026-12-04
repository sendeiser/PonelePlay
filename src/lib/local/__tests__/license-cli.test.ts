// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyLicenseKey } from "../license/verifier";
import { getMachineId } from "../license/machine-id";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const CLI_PATH = path.join(REPO_ROOT, "scripts", "license-cli.mjs");

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

describe("Task 8: scripts/license-cli.mjs keygen, sign & cross-verification with verifyLicenseKey", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poneleplay-cli-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("exported generateKeypairFiles & issueLicenseToken create valid PPL1 monthly and lifetime keys", async () => {
    const cliModule = (await import("../../../../scripts/license-cli.mjs")) as {
      generateKeypairFiles: (
        outDir: string,
        opts?: { force?: boolean },
      ) => {
        outDir: string;
        privateKeyPath: string;
        publicKeyPath: string;
        publicKeyPem: string;
      };
      issueLicenseToken: (opts: {
        privateKeyPem?: string;
        privateKeyPath?: string;
        machineId: string;
        plan: "monthly" | "lifetime";
        days?: number;
        maxTvs: number;
        maxGuests: number;
        nowMs?: number;
      }) => {
        token: string;
        payload: {
          v: number;
          licenseId: string;
          plan: string;
          machineId: string;
          issuedAt: number;
          expiresAt: number | null;
          limits: { maxTvs: number; maxGuests: number };
        };
      };
    };

    const keyDir = path.join(tempDir, "keys");
    const generated = cliModule.generateKeypairFiles(keyDir);

    expect(fs.existsSync(generated.privateKeyPath)).toBe(true);
    expect(fs.existsSync(generated.publicKeyPath)).toBe(true);
    expect(generated.publicKeyPem).toContain("-----BEGIN PUBLIC KEY-----");

    // Refuses accidental overwrite unless force: true
    expect(() => cliModule.generateKeypairFiles(keyDir)).toThrow();

    const machineId = getMachineId("seller-test-rig-01");
    const nowMs = 1_780_000_000_000;

    const monthly = cliModule.issueLicenseToken({
      privateKeyPath: generated.privateKeyPath,
      machineId,
      plan: "monthly",
      days: 30,
      maxTvs: 3,
      maxGuests: 120,
      nowMs,
    });

    expect(monthly.token).toMatch(/^PPL1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const verifiedMonthly = verifyLicenseKey(
      monthly.token,
      machineId,
      generated.publicKeyPem,
      nowMs + 1000,
    );
    expect(verifiedMonthly.valid).toBe(true);
    if (verifiedMonthly.valid) {
      expect(verifiedMonthly.plan).toBe("monthly");
      expect(verifiedMonthly.machineId).toBe(machineId);
      expect(verifiedMonthly.limits).toEqual({ maxTvs: 3, maxGuests: 120 });
      expect(verifiedMonthly.expiresAt).toBe(nowMs + 30 * 24 * 60 * 60 * 1000);
    }

    // Wrong machine fails
    const wrongMachine = verifyLicenseKey(
      monthly.token,
      getMachineId("other-pc"),
      generated.publicKeyPem,
      nowMs + 1000,
    );
    expect(wrongMachine.valid).toBe(false);
    if (!wrongMachine.valid) {
      expect(wrongMachine.code).toBe("MACHINE_MISMATCH");
    }

    // Expired monthly fails after 31 days
    const expiredMonthly = verifyLicenseKey(
      monthly.token,
      machineId,
      generated.publicKeyPem,
      nowMs + 31 * 24 * 60 * 60 * 1000,
    );
    expect(expiredMonthly.valid).toBe(false);
    if (!expiredMonthly.valid) {
      expect(expiredMonthly.code).toBe("LICENSE_EXPIRED");
    }

    // Lifetime key never expires
    const lifetime = cliModule.issueLicenseToken({
      privateKeyPath: generated.privateKeyPath,
      machineId,
      plan: "lifetime",
      maxTvs: 6,
      maxGuests: 300,
      nowMs,
    });
    const verifiedLifetime = verifyLicenseKey(
      lifetime.token,
      machineId,
      generated.publicKeyPem,
      nowMs + 10 * 365 * 24 * 60 * 60 * 1000,
    );
    expect(verifiedLifetime.valid).toBe(true);
    if (verifiedLifetime.valid) {
      expect(verifiedLifetime.plan).toBe("lifetime");
      expect(verifiedLifetime.expiresAt).toBeNull();
      expect(verifiedLifetime.limits).toEqual({ maxTvs: 6, maxGuests: 300 });
    }
  });

  it("executes real CLI `node scripts/license-cli.mjs keygen` and `sign` end-to-end", () => {
    const cliKeysDir = path.join(tempDir, "cli-keys");

    const keygenOut = execFileSync(
      process.execPath,
      [CLI_PATH, "keygen", "--out-dir", cliKeysDir],
      { encoding: "utf8" },
    );
    expect(keygenOut).toContain("public.pem");

    const privPath = path.join(cliKeysDir, "private.pem");
    const pubPath = path.join(cliKeysDir, "public.pem");
    expect(fs.existsSync(privPath)).toBe(true);
    expect(fs.existsSync(pubPath)).toBe(true);

    const pubPem = fs.readFileSync(pubPath, "utf8");
    const machineId = getMachineId("cli-bar-machine-02");

    const signStdout = execFileSync(
      process.execPath,
      [
        CLI_PATH,
        "sign",
        "--key",
        privPath,
        "--machine",
        machineId,
        "--plan",
        "monthly",
        "--days",
        "45",
        "--max-tvs",
        "2",
        "--max-guests",
        "80",
      ],
      { encoding: "utf8" },
    );

    const tokenMatch = /PPL1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.exec(signStdout);
    expect(tokenMatch).not.toBeNull();
    const token = tokenMatch![0];

    const verified = verifyLicenseKey(token, machineId, pubPem);
    expect(verified.valid).toBe(true);
    if (verified.valid) {
      expect(verified.plan).toBe("monthly");
      expect(verified.limits).toEqual({ maxTvs: 2, maxGuests: 80 });
    }

    // Also supports --plan lifetime --json
    const lifetimeJsonRaw = execFileSync(
      process.execPath,
      [
        CLI_PATH,
        "sign",
        "--key",
        privPath,
        "--machine",
        machineId,
        "--plan",
        "lifetime",
        "--max-tvs",
        "4",
        "--max-guests",
        "200",
        "--json",
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(lifetimeJsonRaw) as { ok: boolean; token: string };
    expect(parsed.ok).toBe(true);
    const verifiedLt = verifyLicenseKey(parsed.token, machineId, pubPem);
    expect(verifiedLt.valid).toBe(true);
    if (verifiedLt.valid) {
      expect(verifiedLt.plan).toBe("lifetime");
      expect(verifiedLt.expiresAt).toBeNull();
      expect(verifiedLt.limits).toEqual({ maxTvs: 4, maxGuests: 200 });
    }
  });

  it("contains zero hardcoded private keys anywhere under scripts/ or src/", () => {
    const privatePemPattern = new RegExp(
      `-----BEGIN\\s+(?:[A-Z0-9]+\\s+)?${"PRIVATE"}\\s+${"KEY"}-----`,
    );
    const filesToCheck = [
      ...walkFiles(path.join(REPO_ROOT, "scripts")),
      ...walkFiles(path.join(REPO_ROOT, "src")),
    ];

    expect(filesToCheck.length).toBeGreaterThan(0);

    for (const filePath of filesToCheck) {
      expect(path.extname(filePath).toLowerCase()).not.toBe(".pem");
      const content = fs.readFileSync(filePath, "utf8");
      expect(privatePemPattern.test(content)).toBe(false);
    }
  });
});

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";

export interface MachineIdOptions {
  forceFallback?: boolean;
  hostname?: string;
  mac?: string;
}

const ZERO_MAC = "00:00:00:00:00:00";

let cachedMachineId: string | null = null;

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function readWindowsMachineGuid(): string | null {
  if (process.platform !== "win32") {
    return null;
  }

  try {
    const stdout = execFileSync(
      "reg",
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 2000,
      },
    );
    const match = /MachineGuid\s+REG_[A-Z0-9_]+\s+([^\r\n]+)/i.exec(stdout);
    const guid = match?.[1]?.trim();
    return guid && guid.length > 0 ? guid : null;
  } catch {
    return null;
  }
}

function findFirstNonInternalMac(): string | null {
  const nets = os.networkInterfaces();
  const ifaceNames = Object.keys(nets).sort();

  for (const ifaceName of ifaceNames) {
    const entries = nets[ifaceName];
    if (!entries) continue;

    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const mac = entry.mac?.trim().toLowerCase();
      if (mac && mac !== ZERO_MAC) {
        return mac;
      }
    }
  }

  return null;
}

function resolveFallbackSeed(options?: MachineIdOptions): string {
  const hostname = options?.hostname?.trim() || os.hostname().trim() || "unknown-host";
  const mac =
    options?.mac?.trim().toLowerCase() ||
    findFirstNonInternalMac() ||
    `${os.platform()}-${os.arch()}`;
  return `fallback:${hostname}|${mac}`;
}

/**
 * Returns a deterministic 64-character lowercase SHA-256 machine identifier.
 * On Windows, prefers `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` (cached in memory)
 * with deterministic fallback to `os.hostname()` + first non-internal MAC address.
 */
export function getMachineId(overrideSeed?: string, options?: MachineIdOptions): string {
  if (typeof overrideSeed === "string" && overrideSeed.trim().length > 0) {
    return sha256Hex(overrideSeed.trim());
  }

  if (!options?.forceFallback && cachedMachineId !== null) {
    return cachedMachineId;
  }

  const guid = options?.forceFallback ? null : readWindowsMachineGuid();
  const rawSeed = guid ? `win-machine-guid:${guid}` : resolveFallbackSeed(options);
  const machineId = sha256Hex(rawSeed);

  if (!options?.forceFallback) {
    cachedMachineId = machineId;
  }

  return machineId;
}

/**
 * Clears the in-memory `machineId` cache (for unit tests).
 */
export function resetMachineIdCacheForTests(): void {
  cachedMachineId = null;
}

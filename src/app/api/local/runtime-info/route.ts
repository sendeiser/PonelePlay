import os from "node:os";
import { NextResponse } from "next/server";
import { isLocalRuntime } from "@/lib/local/runtime";
import { getLocalDb } from "@/lib/local/db/connection";
import { ensureDbSchemaReady } from "@/lib/local/db/rpc-schema";
import {
  getPrimaryLocalVenueInfo,
  isInitialSetupCompleted,
} from "@/lib/local/auth/local-auth-service";

export const dynamic = "force-dynamic";

const VIRTUAL_IFACE_PATTERN =
  /(vethernet|wsl|docker|virtualbox|vmware|vbox|hyper-v|loopback|teredo|isatap|tailscale|zerotier|radmin|hamachi|wireguard|openvpn|wintun|npcap|\bvpn\b|\btun\d*\b|\btap\d*\b)/i;

function ipv4PriorityScore(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
  return 3;
}

function collectLanIpv4Addresses(): string[] {
  const nets = os.networkInterfaces();
  const physical: string[] = [];
  const fallback: string[] = [];

  for (const [ifaceName, entries] of Object.entries(nets)) {
    if (!entries) continue;
    const isVirtual = VIRTUAL_IFACE_PATTERN.test(ifaceName);
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && entry.address) {
        const addr = entry.address.trim();
        if (!addr || addr.startsWith("127.") || addr.startsWith("169.254.")) continue;
        if (isVirtual) {
          fallback.push(addr);
        } else {
          physical.push(addr);
        }
      }
    }
  }

  const ordered = (physical.length > 0 ? physical : fallback).sort(
    (a, b) => ipv4PriorityScore(a) - ipv4PriorityScore(b),
  );
  return Array.from(new Set(ordered));
}

export async function GET() {
  if (!isLocalRuntime()) {
    return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  }

  const db = getLocalDb();
  ensureDbSchemaReady(db);

  const setupCompleted = isInitialSetupCompleted(db);
  const venue = getPrimaryLocalVenueInfo(db);
  const port = Number(process.env.PORT || "3000") || 3000;
  const lanHosts = collectLanIpv4Addresses();
  const configuredLanIp = process.env.PONELEPLAY_LAN_IP?.trim();
  const lanIp = configuredLanIp || lanHosts[0] || "127.0.0.1";
  const configuredLanUrl = process.env.PONELEPLAY_LAN_URL?.trim();
  const lanUrl = configuredLanUrl || `http://${lanIp}:${port}`;

  return NextResponse.json({
    ok: true,
    runtime: "local",
    setupCompleted,
    venue,
    lanHosts,
    lanIp,
    lanUrl,
    port,
  });
}

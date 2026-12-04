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

function collectLanIpv4Addresses(): string[] {
  const nets = os.networkInterfaces();
  const ips: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && entry.address) {
        ips.push(entry.address);
      }
    }
  }
  return Array.from(new Set(ips));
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

  return NextResponse.json({
    ok: true,
    runtime: "local",
    setupCompleted,
    venue,
    lanHosts: collectLanIpv4Addresses(),
    port,
  });
}

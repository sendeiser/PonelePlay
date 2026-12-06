import { NextResponse, type NextRequest } from "next/server";
import { isLocalRuntime } from "@/lib/local/runtime";
import { resolveRequestOriginForQr } from "@/lib/local/network/lan-origin";

export const dynamic = "force-dynamic";

const CLOUD_TV_APK_URL = "https://poneleplay.netlify.app/tv.apk";

export async function GET(req: NextRequest) {
  const apkUrl = isLocalRuntime()
    ? (() => {
        const { proto, host } = resolveRequestOriginForQr(req);
        return `${proto}://${host}/tv.apk`;
      })()
    : CLOUD_TV_APK_URL;

  return NextResponse.json(
    {
      ok: true,
      versionCode: 15,
      versionName: "3.4.1",
      apkUrl,
      releaseNotes:
        "Mejora de vinculación LAN en Android TV: prioriza puerto local :3000 de PonelePlay Desktop, valida IP manual al instante y actualiza el panel local.",
      mandatory: false,
      publishedAt: "2026-12-06T00:40:00.000Z",
    },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}


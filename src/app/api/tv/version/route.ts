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
      versionCode: 14,
      versionName: "3.4.0",
      apkUrl,
      releaseNotes:
        "Soporte para PonelePlay Desktop 100% local: autodescubrimiento LAN mDNS (mode=local) en puertos 3000-3002/4321, sincronización sin nube y actualizaciones directas desde la PC local.",
      mandatory: false,
      publishedAt: "2026-12-05T23:55:00.000Z",
    },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}


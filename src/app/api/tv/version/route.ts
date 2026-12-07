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
      versionCode: 20,
      versionName: "3.5.4",
      apkUrl,
      releaseNotes:
        "Android TV v3.5.4: control configurable para pedidos directos a cola, Pre-Cola por N votos o aprobación manual de Cabina.",
      mandatory: false,
      publishedAt: "2026-12-06T23:55:00.000Z",
    },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}


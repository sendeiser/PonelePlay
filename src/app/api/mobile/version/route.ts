import { NextResponse, type NextRequest } from "next/server";
import { isLocalRuntime } from "@/lib/local/runtime";
import { resolveRequestOriginForQr } from "@/lib/local/network/lan-origin";

export const dynamic = "force-dynamic";

const CLOUD_MOBILE_APK_URL = "https://poneleplay.netlify.app/poneleplay-mobile-server.apk";

export async function GET(req: NextRequest) {
  const apkUrl = isLocalRuntime()
    ? (() => {
        const { proto, host } = resolveRequestOriginForQr(req);
        return `${proto}://${host}/poneleplay-mobile-server.apk`;
      })()
    : CLOUD_MOBILE_APK_URL;

  return NextResponse.json(
    {
      ok: true,
      versionCode: 2,
      versionName: "1.1.0",
      apkUrl,
      releaseNotes:
        "PonelePlay Servidor Android v1.1.0: Cabina local completa con Modo Fiesta (Duelos, Ruleta, Turbo, Dedicatorias), Karaoke y modales móviles amplios.",
      mandatory: false,
      publishedAt: "2026-12-06T22:50:00.000Z",
    },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}

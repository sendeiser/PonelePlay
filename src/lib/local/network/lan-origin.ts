import type { NextRequest } from "next/server";
import { isLocalRuntime } from "../runtime";

/**
 * Resolves the external protocol and host:port for QR links emitted by TV/pair APIs.
 * In local mode, infers `http` on LAN HTTP requests and rewrites wildcard/loopback hosts
 * (`0.0.0.0`, `localhost`, `127.0.0.1`) to `PONELEPLAY_LAN_IP` when available.
 */
export function resolveRequestOriginForQr(req: NextRequest): {
  proto: string;
  host: string;
  isLocal: boolean;
} {
  const isLocal = isLocalRuntime();
  if (!isLocal) {
    return {
      proto: req.headers.get("x-forwarded-proto") || "https",
      host: req.headers.get("host") || "poneleplay.netlify.app",
      isLocal: false,
    };
  }

  const forwardedProto = req.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  const reqProto = req.nextUrl?.protocol?.replace(/:$/, "").toLowerCase();
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : reqProto === "https"
        ? "https"
        : "http";

  const rawHost = req.headers.get("host")?.trim() || "";
  const lanIp = process.env.PONELEPLAY_LAN_IP?.trim();
  const defaultPort =
    process.env.PONELEPLAY_LAN_PORT?.trim() || process.env.PORT?.trim() || "3000";

  let hostname = rawHost;
  let port = "";
  if (rawHost.startsWith("[")) {
    const closeIdx = rawHost.indexOf("]");
    if (closeIdx !== -1) {
      hostname = rawHost.slice(0, closeIdx + 1);
      const rest = rawHost.slice(closeIdx + 1);
      if (rest.startsWith(":")) {
        port = rest.slice(1);
      }
    }
  } else {
    const colonIdx = rawHost.lastIndexOf(":");
    if (colonIdx !== -1) {
      hostname = rawHost.slice(0, colonIdx);
      port = rawHost.slice(colonIdx + 1);
    }
  }

  const cleanHostname = hostname.toLowerCase();
  const needsRewrite =
    !rawHost ||
    cleanHostname === "0.0.0.0" ||
    cleanHostname === "localhost" ||
    cleanHostname === "127.0.0.1";

  let resolvedHost = rawHost;
  if (needsRewrite) {
    const targetIp =
      lanIp && lanIp !== "0.0.0.0"
        ? lanIp
        : cleanHostname && cleanHostname !== "0.0.0.0"
          ? hostname
          : "127.0.0.1";
    const targetPort = port || defaultPort;
    resolvedHost = targetPort ? `${targetIp}:${targetPort}` : targetIp;
  }

  return {
    proto,
    host: resolvedHost,
    isLocal: true,
  };
}

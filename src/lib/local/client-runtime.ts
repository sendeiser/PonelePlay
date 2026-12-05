/**
 * Browser-safe and SSR-safe runtime detection helpers with zero `node:*` imports.
 * Respects server-injected `window.__PONELEPLAY_RUNTIME__` so standalone builds made
 * without `NEXT_PUBLIC_PONELEPLAY_RUNTIME=local` still run in local mode in the browser.
 */
export function isClientLocalRuntime(): boolean {
  if (
    typeof process !== "undefined" &&
    process.env &&
    process.env.PONELEPLAY_RUNTIME !== undefined
  ) {
    return process.env.PONELEPLAY_RUNTIME === "local";
  }

  const g = globalThis as { __PONELEPLAY_RUNTIME__?: unknown };
  if (g.__PONELEPLAY_RUNTIME__ === "local") {
    return true;
  }

  return (
    typeof process !== "undefined" &&
    process.env?.NEXT_PUBLIC_PONELEPLAY_RUNTIME === "local"
  );
}

/**
 * Resolves the active local/LAN HTTP & WebSocket port injected by RootLayout or env.
 */
export function getClientLanPort(fallback = 4321): number {
  const g = globalThis as { __PONELEPLAY_LAN_PORT__?: unknown };
  if (
    typeof g.__PONELEPLAY_LAN_PORT__ === "number" &&
    Number.isFinite(g.__PONELEPLAY_LAN_PORT__) &&
    g.__PONELEPLAY_LAN_PORT__ > 0
  ) {
    return g.__PONELEPLAY_LAN_PORT__;
  }

  const raw =
    typeof process !== "undefined" ? process.env?.NEXT_PUBLIC_LAN_HUB_PORT : undefined;
  const parsed = Number(raw || fallback);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

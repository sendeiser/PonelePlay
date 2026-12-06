import { createBrowserSupabase } from "./supabase/browser";
import { findActiveSyncClient } from "@/lib/sync/client";

export const TV_PAIRING_BROADCAST_CHANNEL = "poneleplay-tv-pair";

export interface TvPairingCodeResponse {
  ok: boolean;
  code: string;
  deviceName: string;
  expiresInSeconds: number;
  error?: string;
}

export interface TvPairingConfirmResponse {
  ok: boolean;
  deviceId: string;
  name: string;
  token: string;
  error?: string;
}

export interface TvPairingStatusResponse {
  ok: boolean;
  paired: boolean;
  slug?: string;
  token?: string;
  deviceId?: string;
  name?: string;
  error?: string;
}

export interface TvDisplayConfig {
  mode: "SALON" | "PORTADA" | "VIDEO" | "PLAYLIST" | "CLEAN";
  showQueue: boolean;
  showProposals: boolean;
  theme: "neon" | "minimal" | "gold" | "emerald";
  scale: "compact" | "normal" | "large" | "xlarge";
  tvMuted?: boolean;
  updatedAt?: number;
}

export const DEFAULT_TV_DISPLAY_CONFIG: TvDisplayConfig = {
  mode: "SALON",
  showQueue: true,
  showProposals: true,
  theme: "neon",
  scale: "normal",
  tvMuted: true,
};

export interface PlayerDeviceItem {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  isOnline: boolean;
  displayConfig?: TvDisplayConfig;
}

export async function requestTvPairingCode(
  slug: string = "",
  deviceName: string = "TV Salón",
): Promise<TvPairingCodeResponse> {
  if (slug) {
    try {
      const supabase = createBrowserSupabase();
      const { data, error } = await supabase.rpc("request_tv_pairing_code" as never, {
        p_venue_slug: slug,
        p_device_name: deviceName,
      } as never);

      if (!error && data) {
        const res = data as TvPairingCodeResponse;
        if (res.ok) return res;
      }
    } catch {
      // Fallback to /api/tv/pair
    }
  }

  try {
    const res = await fetch("/api/tv/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "request",
        slug,
        deviceName,
      }),
    });
    if (res.ok) {
      const data = (await res.json()) as TvPairingCodeResponse;
      if (data.ok && data.code) {
        return data;
      }
    }
  } catch {
    // Ignore
  }

  throw new Error("Error al solicitar código de vinculación");
}

const NON_FALLBACK_PAIRING_ERROR_CODES = new Set([
  "LICENSE_LIMIT_TV",
  "CLOCK_ROLLBACK_DETECTED",
  "LICENSE_EXPIRED",
  "LICENSE_INVALID",
  "401",
  "403",
  "42501",
]);

function isNonFallbackPairingError(code?: string | null, message?: string | null): boolean {
  const cleanCode = (code || "").trim();
  const cleanMsg = (message || "").trim();
  return (
    NON_FALLBACK_PAIRING_ERROR_CODES.has(cleanCode) ||
    NON_FALLBACK_PAIRING_ERROR_CODES.has(cleanMsg) ||
    cleanMsg.includes("Authentication required") ||
    cleanMsg.includes("Owner permission required")
  );
}

export function formatPairingLicenseError(code?: string | null, rawMessage?: string | null): string {
  const cleanCode = (code || "").trim();
  const cleanMsg = (rawMessage || "").trim();
  const token = NON_FALLBACK_PAIRING_ERROR_CODES.has(cleanCode)
    ? cleanCode
    : NON_FALLBACK_PAIRING_ERROR_CODES.has(cleanMsg)
      ? cleanMsg
      : "";

  if (token === "LICENSE_LIMIT_TV") {
    return "Tu plan actual alcanzó el máximo de TV(s) conectadas (LICENSE_LIMIT_TV). Desvinculá una pantalla anterior o activá una licencia Pro.";
  }
  if (token === "LICENSE_EXPIRED") {
    return "Tu licencia o período de prueba de 7 días ha expirado (LICENSE_EXPIRED).";
  }
  if (token === "CLOCK_ROLLBACK_DETECTED") {
    return "Se detectó un retroceso en el reloj del sistema. Corregí la fecha y hora para continuar (CLOCK_ROLLBACK_DETECTED).";
  }
  if (token === "LICENSE_INVALID") {
    return "La licencia actual no es válida para este equipo (LICENSE_INVALID).";
  }
  return cleanMsg || cleanCode || "Error al vincular pantalla TV";
}

export async function confirmTvPairingCode(
  slug: string,
  code: string,
  deviceName?: string,
): Promise<TvPairingConfirmResponse> {
  const supabase = createBrowserSupabase();
  let confirmed: TvPairingConfirmResponse | null = null;
  let nonFallbackError: Error | null = null;

  try {
    const { data, error } = await supabase.rpc("confirm_tv_pairing_code" as never, {
      p_venue_slug: slug,
      p_code: code,
      p_device_name: deviceName || null,
    } as never);

    if (error) {
      const errCode = (error as { code?: string }).code;
      if (isNonFallbackPairingError(errCode, error.message)) {
        nonFallbackError = new Error(formatPairingLicenseError(errCode, error.message));
      }
    } else if (data) {
      const res = data as TvPairingConfirmResponse & { code?: string };
      if (res.ok) {
        confirmed = res;
      } else if (isNonFallbackPairingError(res.code, res.error)) {
        nonFallbackError = new Error(formatPairingLicenseError(res.code, res.error));
      }
    }
  } catch {
    // Fallback to /api/tv/pair for zero-state unassigned PINs
  }

  if (nonFallbackError) {
    throw nonFallbackError;
  }

  if (!confirmed) {
    let apiErrorMsg: string | null = null;
    try {
      const apiRes = await fetch("/api/tv/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "confirm",
          slug,
          code,
          deviceName: deviceName || null,
        }),
      });
      const apiData = (await apiRes.json()) as TvPairingConfirmResponse & { code?: string };
      if (apiData.ok) {
        confirmed = apiData;
      } else if (apiData.error || apiData.code) {
        apiErrorMsg = formatPairingLicenseError(apiData.code, apiData.error);
      }
    } catch {
      // Ignore fetch errors in non-browser tests
    }

    if (!confirmed) {
      throw new Error(apiErrorMsg || "Código inválido o vencido");
    }
  }

  // Broadcast to same-device tabs/windows via BroadcastChannel and to remote TVs via Realtime
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const bc = new BroadcastChannel(TV_PAIRING_BROADCAST_CHANNEL);
      bc.postMessage({
        type: "tv_paired",
        code,
        slug,
        token: confirmed.token,
        deviceId: confirmed.deviceId,
        name: confirmed.name,
      });
      bc.close();
    }
  } catch {
    // Non-blocking fallback
  }

  // Broadcast to TV in realtime
  try {
    const channels = typeof supabase.getChannels === "function" ? supabase.getChannels() : [];
    const existing = channels.find(
      (c: { topic?: string }) =>
        c.topic === `playback-control:${slug}` ||
        c.topic === `realtime:playback-control:${slug}`,
    );
    const channel = existing ?? supabase.channel(`playback-control:${slug}`);
    if (channel && typeof channel.send === "function") {
      void channel.send({
        type: "broadcast",
        event: "tv_paired",
        payload: {
          code,
          slug,
          token: confirmed.token,
          deviceId: confirmed.deviceId,
          name: confirmed.name,
        },
      });
    }
  } catch {
    // Non-blocking fallback
  }

  return confirmed;
}

export async function checkTvPairingStatus(
  slug: string,
  code: string,
): Promise<TvPairingStatusResponse> {
  if (slug) {
    try {
      const supabase = createBrowserSupabase();
      const { data, error } = await supabase.rpc("check_tv_pairing_status" as never, {
        p_venue_slug: slug,
        p_code: code,
      } as never);

      if (!error && data) {
        const res = data as TvPairingStatusResponse;
        if (res.paired) return res;
      }
    } catch {
      // Fallback to /api/tv/pair
    }
  }

  try {
    const apiRes = await fetch("/api/tv/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "check",
        slug,
        code,
      }),
    });
    if (apiRes.ok) {
      return (await apiRes.json()) as TvPairingStatusResponse;
    }
  } catch {
    // Ignore
  }

  return { ok: true, paired: false };
}

export async function listVenuePlayerDevices(
  slug: string,
): Promise<PlayerDeviceItem[]> {
  const supabase = createBrowserSupabase();
  const { data, error } = await supabase.rpc("list_venue_player_devices" as never, {
    p_venue_slug: slug,
  } as never);

  if (error) {
    throw new Error(error.message);
  }

  const res = data as { ok: boolean; devices?: PlayerDeviceItem[]; error?: string };
  if (!res.ok) {
    throw new Error(res.error || "Error al listar pantallas TV");
  }

  const devices = res.devices || [];

  // Fetch stored display configs to populate per-device configs
  try {
    const { data: v } = await supabase.from("venues").select("id").eq("slug", slug).maybeSingle();
    if (v?.id) {
      const { data: cfgRow } = await supabase
        .from("venue_playlists")
        .select("description")
        .eq("venue_id", v.id)
        .eq("name", "__tv_display_config__")
        .maybeSingle();

      if (cfgRow?.description) {
        const parsed = JSON.parse(cfgRow.description);
        const globalCfg = parsed.global || parsed;
        const devMap = (parsed.devices || {}) as Record<string, Partial<TvDisplayConfig>>;

        return devices.map((d) => ({
          ...d,
          displayConfig: {
            ...DEFAULT_TV_DISPLAY_CONFIG,
            ...globalCfg,
            ...(devMap[d.id] || {}),
          },
        }));
      }
    }
  } catch {
    // Non-blocking fallback
  }

  return devices;
}

export async function revokePlayerDevice(deviceId: string): Promise<boolean> {
  const supabase = createBrowserSupabase();
  const { error } = await supabase
    .from("player_devices")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", deviceId);

  if (error) {
    throw new Error(error.message);
  }
  return true;
}

export async function updateTvDeviceDisplay(
  slug: string,
  deviceId: string | null,
  config: Partial<TvDisplayConfig>,
): Promise<boolean> {
  const supabase = createBrowserSupabase();
  const targetDeviceId = deviceId || "all";
  const nowMs = Date.now();
  const stampedConfig: Partial<TvDisplayConfig> = {
    ...config,
    updatedAt: typeof config.updatedAt === "number" ? config.updatedAt : nowMs,
  };

  // 1. Dispatch IMMEDIATELY over active LAN/Direct/Cloud WebSocket Sync (<30ms to Web TV & Android TV)
  try {
    const activeSync = findActiveSyncClient(slug);
    if (activeSync) {
      activeSync.sendPartyEvent({
        type: "tv_display_config",
        targetDeviceId,
        config: stampedConfig,
        timestamp: nowMs,
      });
      if (targetDeviceId === "all") {
        activeSync.sendCommand("set_tv_display", {
          targetDeviceId,
          config: stampedConfig,
        });
      }
    }
  } catch {
    // Non-blocking WS dispatch
  }

  // 2. Broadcast immediately to legacy Supabase Realtime channel for passive fallback TVs
  try {
    const channels = typeof supabase.getChannels === "function" ? supabase.getChannels() : [];
    const active = channels.find(
      (c: { topic?: string; state?: string }) =>
        (c.topic === `playback-control:${slug}` ||
          c.topic === `realtime:playback-control:${slug}`) &&
        c.state === "joined",
    );
    if (active && typeof active.send === "function") {
      void active.send({
        type: "broadcast",
        event: "tv_display_config",
        payload: {
          targetDeviceId,
          config: stampedConfig,
          timestamp: nowMs,
        },
      });
      void active.send({
        type: "broadcast",
        event: "playback_command",
        payload: {
          command: "set_tv_display",
          payload: {
            targetDeviceId,
            config: stampedConfig,
          },
          timestamp: nowMs,
        },
      });
    }
  } catch {
    // Non-blocking fallback
  }

  // 3. Persist in database and broadcast via server route
  try {
    const res = await fetch("/api/tv/display-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug, deviceId, config: stampedConfig }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export type EqualizerBandId = "60" | "170" | "400" | "1000" | "3500" | "10000";

export type EqualizerPresetId =
  | "flat"
  | "club"
  | "bass_boost"
  | "vocal_karaoke"
  | "bar_warm"
  | "rock_live"
  | "custom";

export interface EqualizerBandSpec {
  id: EqualizerBandId;
  frequency: number;
  type: BiquadFilterType;
  q: number;
  label: string;
  subtitle: string;
}

export interface EqualizerConfig {
  enabled: boolean;
  preampDb: number;
  bands: Record<EqualizerBandId, number>;
  limiterEnabled: boolean;
  preset: EqualizerPresetId;
  boostDisclaimerAccepted: boolean;
  boostDisclaimerAcceptedAt: string | null;
}

export interface EqualizerPreset {
  id: Exclude<EqualizerPresetId, "custom">;
  label: string;
  description: string;
  preampDb: number;
  bands: Record<EqualizerBandId, number>;
}

export const EQ_BAND_MIN_DB = -12;
export const EQ_BAND_MAX_DB = 12;
export const EQ_PREAMP_MIN_DB = -12;
export const EQ_PREAMP_SAFE_MAX_DB = 6;
export const EQ_PREAMP_EXTREME_MAX_DB = 18;
export const EQ_SPEAKER_WARNING_THRESHOLD_DB = 6;

export const EQUALIZER_BANDS: readonly EqualizerBandSpec[] = [
  { id: "60", frequency: 60, type: "lowshelf", q: 0.7, label: "60 Hz", subtitle: "Sub" },
  { id: "170", frequency: 170, type: "peaking", q: 1.1, label: "170 Hz", subtitle: "Graves" },
  { id: "400", frequency: 400, type: "peaking", q: 1.1, label: "400 Hz", subtitle: "Med-G" },
  { id: "1000", frequency: 1000, type: "peaking", q: 1.1, label: "1 kHz", subtitle: "Voces" },
  { id: "3500", frequency: 3500, type: "peaking", q: 1.1, label: "3.5 kHz", subtitle: "Brillo" },
  { id: "10000", frequency: 10000, type: "highshelf", q: 0.7, label: "10 kHz", subtitle: "Agudos" },
] as const;

export const FLAT_BANDS: Record<EqualizerBandId, number> = {
  "60": 0,
  "170": 0,
  "400": 0,
  "1000": 0,
  "3500": 0,
  "10000": 0,
};

export const DEFAULT_EQUALIZER_CONFIG: EqualizerConfig = {
  enabled: false,
  preampDb: 0,
  bands: { ...FLAT_BANDS },
  limiterEnabled: true,
  preset: "flat",
  boostDisclaimerAccepted: false,
  boostDisclaimerAcceptedAt: null,
};

export const EQUALIZER_PRESETS: readonly EqualizerPreset[] = [
  {
    id: "flat",
    label: "Plano",
    description: "Sin refuerzo ni recorte (0 dB)",
    preampDb: 0,
    bands: { "60": 0, "170": 0, "400": 0, "1000": 0, "3500": 0, "10000": 0 },
  },
  {
    id: "club",
    label: "Club / Boliche",
    description: "Subgraves profundos y brillo nítido",
    preampDb: 2,
    bands: { "60": 5, "170": 3, "400": -1, "1000": 0, "3500": 3, "10000": 4 },
  },
  {
    id: "bass_boost",
    label: "Bass Boost",
    description: "Máximo empuje en graves",
    preampDb: 3,
    bands: { "60": 7, "170": 5, "400": 1, "1000": 0, "3500": 1, "10000": 1 },
  },
  {
    id: "vocal_karaoke",
    label: "Voces / Karaoke",
    description: "Presencia vocal clara sobre la base",
    preampDb: 1.5,
    bands: { "60": -1, "170": 0, "400": 2, "1000": 5, "3500": 4, "10000": 2 },
  },
  {
    id: "bar_warm",
    label: "Bar / Ambiente",
    description: "Sonido cálido sin fatiga auditiva",
    preampDb: 0,
    bands: { "60": 3, "170": 2, "400": 1, "1000": 0, "3500": -1, "10000": 1 },
  },
  {
    id: "rock_live",
    label: "Rock / Vivo",
    description: "Pegada de batería y guitarras presentes",
    preampDb: 2,
    bands: { "60": 4, "170": 2, "400": -1, "1000": 1, "3500": 4, "10000": 3 },
  },
] as const;

const VALID_PRESETS = new Set<string>([
  "flat",
  "club",
  "bass_boost",
  "vocal_karaoke",
  "bar_warm",
  "rock_live",
  "custom",
]);

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(max, Math.max(min, value));
}

function roundHalfDb(value: number): number {
  return Math.round(value * 2) / 2;
}

/**
 * Converts a decibel value to linear amplitude gain (`10^(db/20)`).
 */
export function dbToLinearGain(db: number): number {
  const safeDb = clamp(Number(db), -24, EQ_PREAMP_EXTREME_MAX_DB);
  return Math.pow(10, safeDb / 20);
}

/**
 * Validates and clamps an arbitrary equalizer payload, strictly capping `preampDb` at +6 dB
 * unless `boostDisclaimerAccepted` is explicitly true.
 */
export function sanitizeEqualizerConfig(raw: unknown): EqualizerConfig {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const boostDisclaimerAccepted = obj.boostDisclaimerAccepted === true;
  const maxPreamp = boostDisclaimerAccepted ? EQ_PREAMP_EXTREME_MAX_DB : EQ_PREAMP_SAFE_MAX_DB;

  const rawBands =
    obj.bands && typeof obj.bands === "object" ? (obj.bands as Record<string, unknown>) : {};

  const bands: Record<EqualizerBandId, number> = {
    "60": roundHalfDb(clamp(Number(rawBands["60"] ?? 0), EQ_BAND_MIN_DB, EQ_BAND_MAX_DB)),
    "170": roundHalfDb(clamp(Number(rawBands["170"] ?? 0), EQ_BAND_MIN_DB, EQ_BAND_MAX_DB)),
    "400": roundHalfDb(clamp(Number(rawBands["400"] ?? 0), EQ_BAND_MIN_DB, EQ_BAND_MAX_DB)),
    "1000": roundHalfDb(clamp(Number(rawBands["1000"] ?? 0), EQ_BAND_MIN_DB, EQ_BAND_MAX_DB)),
    "3500": roundHalfDb(clamp(Number(rawBands["3500"] ?? 0), EQ_BAND_MIN_DB, EQ_BAND_MAX_DB)),
    "10000": roundHalfDb(clamp(Number(rawBands["10000"] ?? 0), EQ_BAND_MIN_DB, EQ_BAND_MAX_DB)),
  };

  const presetRaw = typeof obj.preset === "string" ? obj.preset : "flat";
  const preset: EqualizerPresetId = VALID_PRESETS.has(presetRaw)
    ? (presetRaw as EqualizerPresetId)
    : "flat";

  return {
    enabled: Boolean(obj.enabled),
    preampDb: roundHalfDb(clamp(Number(obj.preampDb ?? 0), EQ_PREAMP_MIN_DB, maxPreamp)),
    bands,
    limiterEnabled: obj.limiterEnabled === undefined ? true : Boolean(obj.limiterEnabled),
    preset,
    boostDisclaimerAccepted,
    boostDisclaimerAcceptedAt:
      boostDisclaimerAccepted && typeof obj.boostDisclaimerAcceptedAt === "string"
        ? obj.boostDisclaimerAcceptedAt
        : null,
  };
}

/**
 * Estimates combined peak dB gain (preamp + highest positive band boost) when EQ is active.
 */
export function computePeakBoostDb(config: EqualizerConfig): number {
  if (!config.enabled) return 0;
  const maxBand = Math.max(0, ...Object.values(config.bands));
  return Math.round((config.preampDb + maxBand) * 10) / 10;
}

/**
 * Returns true when EQ gain exceeds safe nominal levels (> +6 dB preamp or > +10 dB combined peak).
 */
export function isHighRiskGain(config: EqualizerConfig): boolean {
  if (!config.enabled) return false;
  return config.preampDb > EQ_PREAMP_SAFE_MAX_DB || computePeakBoostDb(config) > 10;
}

/**
 * Applies a named preset to the current config while preserving disclaimer & limiter settings.
 */
export function applyEqualizerPreset(
  current: EqualizerConfig,
  presetId: Exclude<EqualizerPresetId, "custom">,
): EqualizerConfig {
  const found = EQUALIZER_PRESETS.find((p) => p.id === presetId) ?? EQUALIZER_PRESETS[0];
  return sanitizeEqualizerConfig({
    ...current,
    enabled: presetId === "flat" ? current.enabled : true,
    preampDb: found.preampDb,
    bands: { ...found.bands },
    preset: found.id,
  });
}

function storageKey(slug: string): string {
  return `poneleplay.eq.${slug}`;
}

export function loadEqualizerConfig(slug: string): EqualizerConfig {
  if (typeof window === "undefined" || !slug) {
    return { ...DEFAULT_EQUALIZER_CONFIG, bands: { ...FLAT_BANDS } };
  }
  try {
    const raw = window.localStorage.getItem(storageKey(slug));
    if (!raw) {
      return { ...DEFAULT_EQUALIZER_CONFIG, bands: { ...FLAT_BANDS } };
    }
    return sanitizeEqualizerConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_EQUALIZER_CONFIG, bands: { ...FLAT_BANDS } };
  }
}

export function saveEqualizerConfig(slug: string, config: EqualizerConfig): void {
  if (typeof window === "undefined" || !slug) return;
  try {
    const safe = sanitizeEqualizerConfig(config);
    window.localStorage.setItem(storageKey(slug), JSON.stringify(safe));
  } catch {
    // Non-blocking storage error
  }
}

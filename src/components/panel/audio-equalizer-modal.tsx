"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Volume2,
  X,
} from "lucide-react";
import {
  DEFAULT_EQUALIZER_CONFIG,
  EQUALIZER_BANDS,
  EQUALIZER_PRESETS,
  EQ_BAND_MAX_DB,
  EQ_BAND_MIN_DB,
  EQ_PREAMP_EXTREME_MAX_DB,
  EQ_PREAMP_MIN_DB,
  EQ_PREAMP_SAFE_MAX_DB,
  FLAT_BANDS,
  applyEqualizerPreset,
  computePeakBoostDb,
  isHighRiskGain,
  sanitizeEqualizerConfig,
  type EqualizerBandId,
  type EqualizerConfig,
  type EqualizerPresetId,
} from "@/lib/domain/equalizer";

interface AudioEqualizerModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: EqualizerConfig;
  onChange: (next: EqualizerConfig) => void;
}

function formatDb(db: number): string {
  const fixed = db.toFixed(1);
  return db > 0 ? `+${fixed} dB` : `${fixed} dB`;
}

export function AudioEqualizerModal({
  isOpen,
  onClose,
  config,
  onChange,
}: AudioEqualizerModalProps) {
  const [disclaimerPromptOpen, setDisclaimerPromptOpen] = useState(false);
  const [disclaimerChecked, setDisclaimerChecked] = useState(false);
  const [pendingPreampDb, setPendingPreampDb] = useState<number | null>(null);
  const [isDesktopBridge, setIsDesktopBridge] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const desktopObj = (window as { poneleplayDesktop?: { setAudioEqualizer?: unknown } })
      .poneleplayDesktop;
    setIsDesktopBridge(typeof desktopObj?.setAudioEqualizer === "function");
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setDisclaimerPromptOpen(false);
      setDisclaimerChecked(false);
      setPendingPreampDb(null);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const peakDb = computePeakBoostDb(config);
  const highRisk = isHighRiskGain(config);

  const handleToggleEnabled = () => {
    onChange(
      sanitizeEqualizerConfig({
        ...config,
        enabled: !config.enabled,
      }),
    );
  };

  const handleReset = () => {
    setDisclaimerPromptOpen(false);
    setDisclaimerChecked(false);
    setPendingPreampDb(null);
    onChange({
      ...DEFAULT_EQUALIZER_CONFIG,
      bands: { ...FLAT_BANDS },
      boostDisclaimerAccepted: config.boostDisclaimerAccepted,
      boostDisclaimerAcceptedAt: config.boostDisclaimerAcceptedAt,
    });
  };

  const handleSelectPreset = (presetId: Exclude<EqualizerPresetId, "custom">) => {
    onChange(applyEqualizerPreset(config, presetId));
  };

  const handlePreampChange = (rawNextDb: number) => {
    if (rawNextDb > EQ_PREAMP_SAFE_MAX_DB && !config.boostDisclaimerAccepted) {
      setPendingPreampDb(Math.min(EQ_PREAMP_EXTREME_MAX_DB, rawNextDb));
      setDisclaimerPromptOpen(true);
      onChange(
        sanitizeEqualizerConfig({
          ...config,
          enabled: true,
          preampDb: EQ_PREAMP_SAFE_MAX_DB,
          preset: "custom",
        }),
      );
      return;
    }

    onChange(
      sanitizeEqualizerConfig({
        ...config,
        enabled: true,
        preampDb: rawNextDb,
        preset: "custom",
      }),
    );
  };

  const handleBandChange = (bandId: EqualizerBandId, db: number) => {
    onChange(
      sanitizeEqualizerConfig({
        ...config,
        enabled: true,
        preset: "custom",
        bands: {
          ...config.bands,
          [bandId]: db,
        },
      }),
    );
  };

  const handleAcceptDisclaimer = () => {
    if (!disclaimerChecked) return;
    const targetDb =
      pendingPreampDb !== null && pendingPreampDb > EQ_PREAMP_SAFE_MAX_DB
        ? pendingPreampDb
        : 9;
    setDisclaimerPromptOpen(false);
    setDisclaimerChecked(false);
    setPendingPreampDb(null);
    onChange(
      sanitizeEqualizerConfig({
        ...config,
        enabled: true,
        boostDisclaimerAccepted: true,
        boostDisclaimerAcceptedAt: new Date().toISOString(),
        preampDb: targetDb,
        preset: "custom",
      }),
    );
  };

  return (
    <div
      className="fixed inset-0 z-[105] bg-black/75 backdrop-blur-md flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Ecualizador y Ganancia dB"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl bg-th-shell border border-th-border rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-th-border bg-th-recessed/70">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-10 rounded-xl bg-th-accent-soft border border-th-accent/40 flex items-center justify-center text-th-accent shrink-0">
              <SlidersHorizontal className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-bold text-th-text tracking-tight">
                  Ecualizador &amp; Ganancia dB
                </h2>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-th-recessed border border-th-border text-th-text-2">
                  {isDesktopBridge
                    ? "Desktop: YouTube + MP3"
                    : "Web: MP3 locales (YouTube requiere Desktop)"}
                </span>
              </div>
              <p className="text-xs text-th-muted">
                Ajustá frecuencias (60 Hz – 10 kHz) y empuje maestro en decibeles
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleToggleEnabled}
              aria-pressed={config.enabled}
              className={`h-8 px-3 rounded-xl font-mono text-xs font-bold border transition-all cursor-pointer ${
                config.enabled
                  ? "bg-th-accent text-white border-th-accent shadow-sm"
                  : "bg-th-recessed text-th-muted border-th-border hover:text-th-text"
              }`}
            >
              {config.enabled ? "EQ ACTIVO" : "EQ APAGADO"}
            </button>

            <button
              type="button"
              onClick={handleReset}
              className="h-8 px-2.5 rounded-xl bg-th-recessed border border-th-border text-th-text-2 hover:text-th-text text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
              title="Restablecer a Plano (0 dB)"
            >
              <RotateCcw className="size-3.5" />
              <span>Restablecer</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="size-8 rounded-xl bg-th-recessed border border-th-border text-th-text-2 hover:text-th-text flex items-center justify-center transition-colors cursor-pointer"
              aria-label="Cerrar ecualizador"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        <div className="p-5 sm:p-6 space-y-5 overflow-y-auto">
          {/* Presets */}
          <div className="space-y-2">
            <span className="text-[11px] font-mono uppercase tracking-wider text-th-muted font-bold block">
              Perfiles rápidos
            </span>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {EQUALIZER_PRESETS.map((preset) => {
                const active = config.preset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handleSelectPreset(preset.id)}
                    className={`text-left px-3 py-2 rounded-xl border transition-all cursor-pointer ${
                      active
                        ? "bg-th-accent-soft border-th-accent text-th-text"
                        : "bg-th-recessed/70 border-th-border text-th-text-2 hover:text-th-text hover:border-th-accent/40"
                    }`}
                  >
                    <div className="text-xs font-bold leading-tight">{preset.label}</div>
                    <div className="text-[10px] text-th-muted truncate mt-0.5">
                      {preset.description}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Preamp Master dB Boost + Speaker Safety Disclaimer */}
          <div className="rounded-2xl bg-th-recessed/80 border border-th-border p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Volume2 className="size-4 text-th-accent" />
                <div>
                  <div className="text-sm font-bold text-th-text">
                    Ganancia Master (Preamp dB)
                  </div>
                  <div className="text-[11px] text-th-muted">
                    Rango seguro: {EQ_PREAMP_MIN_DB} a +{EQ_PREAMP_SAFE_MAX_DB} dB · Extremo hasta +{EQ_PREAMP_EXTREME_MAX_DB} dB bajo tu responsabilidad
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span
                  className={`font-mono text-sm font-black tabular-nums px-2.5 py-1 rounded-lg border ${
                    config.preampDb > EQ_PREAMP_SAFE_MAX_DB
                      ? "bg-th-danger-soft border-th-danger/50 text-th-danger"
                      : config.preampDb > 0
                        ? "bg-th-amber-soft border-th-amber/40 text-th-amber"
                        : "bg-th-shell border-th-border text-th-text"
                  }`}
                >
                  {formatDb(config.preampDb)}
                </span>
                <span className="text-[11px] font-mono text-th-muted tabular-nums">
                  Pico: {formatDb(peakDb)}
                </span>
              </div>
            </div>

            <div className="space-y-1.5">
              <input
                type="range"
                aria-label="Ganancia master en dB"
                min={EQ_PREAMP_MIN_DB}
                max={EQ_PREAMP_EXTREME_MAX_DB}
                step="0.5"
                value={config.preampDb}
                onChange={(e) => handlePreampChange(Number(e.target.value))}
                className={`w-full h-2 rounded-lg cursor-pointer bg-th-border ${
                  config.preampDb > EQ_PREAMP_SAFE_MAX_DB
                    ? "accent-rose-500"
                    : "accent-th-accent"
                }`}
              />
              <div className="flex justify-between text-[10px] font-mono text-th-muted tabular-nums">
                <span>-12 dB</span>
                <span>0 dB</span>
                <span className="text-amber-400 font-bold">+6 dB (máx. seguro)</span>
                <span className="text-rose-400 font-bold">+18 dB (riesgo rotura)</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() =>
                  onChange(
                    sanitizeEqualizerConfig({
                      ...config,
                      limiterEnabled: !config.limiterEnabled,
                    }),
                  )
                }
                aria-pressed={config.limiterEnabled}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] font-semibold border transition-colors cursor-pointer ${
                  config.limiterEnabled
                    ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                    : "bg-th-shell border-th-border text-th-muted hover:text-th-text"
                }`}
              >
                <ShieldCheck className="size-3.5" />
                <span>
                  Limitador protector: {config.limiterEnabled ? "ACTIVADO" : "DESACTIVADO"}
                </span>
              </button>

              {!config.boostDisclaimerAccepted ? (
                <button
                  type="button"
                  onClick={() => {
                    setPendingPreampDb(9);
                    setDisclaimerPromptOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-amber-500/15 border border-amber-500/40 text-amber-300 hover:bg-amber-500/25 transition-colors cursor-pointer"
                >
                  <AlertTriangle className="size-3.5" />
                  <span>Desbloquear +6 a +18 dB</span>
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-rose-300">
                  <ShieldAlert className="size-3.5" />
                  <span>Boost extremo habilitado bajo tu responsabilidad</span>
                </span>
              )}
            </div>

            {/* Mandatory Caution Modal/Card when attempting > +6 dB */}
            {disclaimerPromptOpen && !config.boostDisclaimerAccepted && (
              <div
                role="alertdialog"
                aria-label="Precaución por daño a parlantes"
                className="mt-2 rounded-2xl border-2 border-rose-500/70 bg-rose-950/50 p-4 space-y-3 text-rose-100"
              >
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="size-5 text-rose-400 shrink-0 mt-0.5" />
                  <div className="space-y-1 text-xs leading-relaxed">
                    <p className="font-bold text-rose-200 uppercase tracking-wide">
                      Precaución — Riesgo de rotura de parlantes
                    </p>
                    <p>
                      Subir la ganancia por encima de <strong>+{EQ_PREAMP_SAFE_MAX_DB} dB</strong>{" "}
                      puede provocar saturación digital (clipping), distorsión extrema y quemar o
                      romper parlantes, drivers o amplificadores.{" "}
                      <strong>
                        Si subís el nivel de más y se rompe un parlante o equipo de sonido,
                        PonelePlay no se hace cargo ni asume responsabilidad alguna.
                      </strong>
                    </p>
                  </div>
                </div>

                <label className="flex items-start gap-2 text-xs font-semibold text-rose-100 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={disclaimerChecked}
                    onChange={(e) => setDisclaimerChecked(e.target.checked)}
                    className="mt-0.5 size-4 accent-rose-500 cursor-pointer"
                  />
                  <span>
                    Entiendo la advertencia y acepto que PonelePlay no se hace cargo si se rompe o
                    daña el parlante por exceso de ganancia.
                  </span>
                </label>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setDisclaimerPromptOpen(false);
                      setDisclaimerChecked(false);
                      setPendingPreampDb(null);
                    }}
                    className="h-8 px-3 rounded-xl bg-th-shell border border-th-border text-xs font-semibold text-th-text-2 hover:text-th-text cursor-pointer"
                  >
                    Cancelar (mantener máx. +{EQ_PREAMP_SAFE_MAX_DB} dB)
                  </button>
                  <button
                    type="button"
                    disabled={!disclaimerChecked}
                    onClick={handleAcceptDisclaimer}
                    className="h-8 px-3 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    Aceptar y desbloquear hasta +{EQ_PREAMP_EXTREME_MAX_DB} dB
                  </button>
                </div>
              </div>
            )}

            {/* Persistent warning banners */}
            {highRisk ? (
              <div className="rounded-xl border border-rose-500/50 bg-rose-950/40 px-3 py-2 flex items-center gap-2 text-xs text-rose-200 font-semibold">
                <AlertTriangle className="size-4 text-rose-400 shrink-0" />
                <span>
                  ⚠️ Ganancia extrema activa ({formatDb(peakDb)} pico). Si subís de más y se rompe el
                  parlante, PonelePlay no se hace cargo.
                </span>
              </div>
            ) : config.enabled && config.preampDb > 0 ? (
              <div className="rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2 flex items-center gap-2 text-[11px] text-amber-200">
                <AlertTriangle className="size-3.5 text-amber-400 shrink-0" />
                <span>
                  Precaución: evitá saturar tus bafles o tweeters. Ante rotura de parlantes por
                  exceso de volumen/dB, PonelePlay no se hace cargo.
                </span>
              </div>
            ) : null}
          </div>

          {/* 6-Band Graphic Equalizer */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono uppercase tracking-wider text-th-muted font-bold">
                Bandas de frecuencia (-12 dB a +12 dB)
              </span>
              <span className="text-[11px] font-mono text-th-muted">
                Tip: para evitar distorsión bajá graves antes de subir ganancia
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-2.5">
              {EQUALIZER_BANDS.map((band) => {
                const val = config.bands[band.id];
                return (
                  <div
                    key={band.id}
                    className="rounded-2xl bg-th-recessed/70 border border-th-border p-3 flex flex-col items-center gap-2"
                  >
                    <div className="text-center">
                      <div className="text-xs font-bold text-th-text">{band.label}</div>
                      <div className="text-[10px] font-mono text-th-muted">{band.subtitle}</div>
                    </div>

                    <span
                      className={`text-[11px] font-mono font-bold tabular-nums px-2 py-0.5 rounded-md ${
                        val > 6
                          ? "bg-amber-500/20 text-amber-300"
                          : val > 0
                            ? "bg-th-accent-soft text-th-accent"
                            : val < 0
                              ? "bg-th-shell text-th-muted"
                              : "text-th-text-2"
                      }`}
                    >
                      {formatDb(val)}
                    </span>

                    <input
                      type="range"
                      aria-label={`Banda ${band.label}`}
                      min={EQ_BAND_MIN_DB}
                      max={EQ_BAND_MAX_DB}
                      step="0.5"
                      value={val}
                      onChange={(e) => handleBandChange(band.id, Number(e.target.value))}
                      className="w-full h-1.5 accent-th-accent bg-th-border rounded-lg cursor-pointer"
                    />

                    <div className="w-full flex justify-between text-[9px] font-mono text-th-muted tabular-nums">
                      <span>-12</span>
                      <span>0</span>
                      <span>+12</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

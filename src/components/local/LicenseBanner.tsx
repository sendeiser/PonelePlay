"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  KeyRound,
  ShieldAlert,
  X,
} from "lucide-react";

interface LicenseBannerState {
  valid: boolean;
  status: "trial" | "active" | "expired" | "invalid";
  plan: string;
  code: string | null;
  machineId: string;
  maxTvs: number;
  maxGuests: number;
  clockRollbackDetected: boolean;
  daysRemaining: number | null;
}

import type { PanelRole } from "@/lib/domain/permissions";

export interface LicenseBannerProps {
  role?: PanelRole;
}

export function LicenseBanner({ role = "owner" }: LicenseBannerProps) {
  const [license, setLicense] = useState<LicenseBannerState | null>(null);
  const [machineId, setMachineId] = useState<string>("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [dismissedEarlyTrial, setDismissedEarlyTrial] = useState(false);
  const [licenseKey, setLicenseKey] = useState("");
  const [activating, setActivating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/local/license", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        machineId?: string;
        license?: LicenseBannerState;
      };
      if (data.ok && data.license) {
        setLicense(data.license);
        setMachineId(data.machineId || data.license.machineId || "");
        if (
          role === "owner" &&
          (data.license.status === "expired" || data.license.status === "invalid")
        ) {
          setDrawerOpen(true);
        }
      }
    } catch {
      // Silent fallback if endpoint unreachable
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  if (!license) {
    return null;
  }

  const isRollback = license.clockRollbackDetected || license.code === "CLOCK_ROLLBACK_DETECTED";
  const isExpiredOrInvalid =
    !isRollback && (license.status === "expired" || license.status === "invalid");
  const isTrialExpiringSoon =
    license.status === "trial" && (license.daysRemaining ?? 7) <= 3;
  const isPaidExpiringSoon =
    license.status === "active" &&
    license.daysRemaining !== null &&
    license.daysRemaining <= 3;
  const isEarlyTrial =
    license.status === "trial" && !isTrialExpiringSoon && !isRollback;

  if (
    license.status === "active" &&
    !isRollback &&
    !isPaidExpiringSoon
  ) {
    return null;
  }

  if (isEarlyTrial && dismissedEarlyTrial && !drawerOpen) {
    return null;
  }

  const isUrgent = isRollback || isExpiredOrInvalid;
  const isWarning = !isUrgent && (isTrialExpiringSoon || isPaidExpiringSoon);

  const containerStyle = isUrgent
    ? "bg-th-danger-soft border-th-danger/40 text-th-text"
    : isWarning
      ? "bg-amber-500/10 border-amber-500/35 text-th-text"
      : "bg-th-recessed border-th-border text-th-text";

  const iconColor = isUrgent
    ? "text-th-danger"
    : isWarning
      ? "text-amber-500"
      : "text-th-accent";

  const daysText =
    license.daysRemaining === 1
      ? "1 día"
      : `${license.daysRemaining ?? 0} días`;

  let headline = "";
  let subline = "";

  if (isRollback) {
    headline = "Reloj del sistema alterado";
    subline =
      "Se detectó un retroceso en la fecha/hora de este equipo. Corregí el reloj del sistema para reanudar el uso.";
  } else if (license.status === "expired") {
    headline =
      license.plan === "trial_7d"
        ? "Tu prueba gratuita de 7 días expiró"
        : "Tu licencia venció";
    subline =
      "Activá una clave PPL1 offline para continuar abriendo noches y conectando pantallas.";
  } else if (license.status === "invalid") {
    headline = "Licencia no válida para este equipo";
    subline =
      "La clave guardada no corresponde a este equipo o está dañada. Ingresá una nueva clave PPL1.";
  } else if (isPaidExpiringSoon) {
    headline = `Tu licencia vence en ${daysText}`;
    subline = `Plan ${license.plan} · ${license.maxTvs} TV(s) · ${license.maxGuests} invitados. Solicitá tu renovación offline.`;
  } else if (isTrialExpiringSoon) {
    headline = `Te quedan ${daysText} de prueba gratuita`;
    subline = `Límite de prueba: ${license.maxTvs} TV · ${license.maxGuests} invitados por noche.`;
  } else {
    headline = `Prueba gratuita activa (${daysText} restantes)`;
    subline = `Límite actual: ${license.maxTvs} TV · ${license.maxGuests} invitados.`;
  }

  async function handleCopyMachineId() {
    if (!machineId) return;
    setError(null);
    try {
      await navigator.clipboard.writeText(machineId);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("No se pudo copiar el ID de equipo.");
    }
  }

  async function handleActivate(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = licenseKey.trim();
    if (!trimmed) {
      setError("Pegá una clave PPL1 para activar.");
      return;
    }

    setActivating(true);
    setError(null);
    try {
      const res = await fetch("/api/local/license", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ licenseKey: trimmed }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        machineId?: string;
        license?: LicenseBannerState;
      };

      if (!res.ok || !data.ok || !data.license) {
        setError(data.error || "No se pudo activar la clave de licencia.");
        return;
      }

      setLicense(data.license);
      if (data.machineId) {
        setMachineId(data.machineId);
      }
      setLicenseKey("");
      setDrawerOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al activar licencia.");
    } finally {
      setActivating(false);
    }
  }

  return (
    <div className={`mb-5 rounded-2xl border p-4 transition-all ${containerStyle}`}>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span className={`mt-0.5 shrink-0 ${iconColor}`}>
            {isRollback ? (
              <ShieldAlert className="size-5" />
            ) : isUrgent || isWarning ? (
              <AlertTriangle className="size-5" />
            ) : (
              <Clock className="size-5" />
            )}
          </span>
          <div className="min-w-0">
            <p className="text-xs sm:text-sm font-bold text-th-text">{headline}</p>
            <p className="text-[11px] sm:text-xs text-th-text-2 mt-0.5">{subline}</p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {role === "owner" ? (
            <button
              type="button"
              onClick={() => {
                setDrawerOpen((prev) => !prev);
                setError(null);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-th-accent hover:bg-th-accent-hover text-white font-semibold text-xs transition-colors cursor-pointer"
            >
              <KeyRound className="size-3.5" />
              <span>{drawerOpen ? "Cerrar" : "Activar licencia"}</span>
            </button>
          ) : (
            <span className="text-[11px] font-mono text-th-muted">
              Consultá al administrador para activar
            </span>
          )}

          {isEarlyTrial && !drawerOpen && (
            <button
              type="button"
              onClick={() => setDismissedEarlyTrial(true)}
              aria-label="Ocultar aviso de prueba"
              className="p-1.5 rounded-lg text-th-muted hover:text-th-text hover:bg-th-hover transition-colors cursor-pointer"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
      </div>

      {drawerOpen && role === "owner" && (
        <div className="mt-4 pt-4 border-t border-th-border/60 space-y-3">
          {error && (
            <div className="rounded-xl bg-th-danger-soft border border-th-danger/30 px-3 py-2 text-xs text-th-danger font-mono">
              {error}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-th-card border border-th-border rounded-xl p-3">
            <div className="min-w-0">
              <div className="text-[11px] font-mono uppercase text-th-muted">
                ID de equipo (envialo por WhatsApp al vendedor)
              </div>
              <div className="font-mono text-[11px] text-th-text break-all mt-0.5 select-all">
                {machineId}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void handleCopyMachineId()}
              disabled={!machineId}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-th-recessed hover:bg-th-hover border border-th-border text-xs font-semibold text-th-text shrink-0 cursor-pointer"
            >
              {copied ? (
                <>
                  <Check className="size-3.5 text-th-emerald" />
                  <span>¡Copiado!</span>
                </>
              ) : (
                <>
                  <Copy className="size-3.5 text-th-accent" />
                  <span>Copiar ID</span>
                </>
              )}
            </button>
          </div>

          {!isRollback && (
            <form
              onSubmit={(e) => void handleActivate(e)}
              className="flex flex-col sm:flex-row gap-2"
            >
              <input
                type="text"
                value={licenseKey}
                onChange={(e) => setLicenseKey(e.target.value)}
                disabled={activating}
                placeholder="Pegá tu clave PPL1..."
                aria-label="Clave de licencia PPL1"
                className="ui-input h-10 flex-1 font-mono text-xs"
              />
              <button
                type="submit"
                disabled={activating || !licenseKey.trim()}
                className="h-10 px-4 rounded-xl bg-th-accent hover:bg-th-accent-hover text-white font-semibold text-xs transition-colors disabled:opacity-50 shrink-0 cursor-pointer"
              >
                {activating ? "Validando..." : "Confirmar activación"}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  PartyPopper,
  ShieldCheck,
  Sparkles,
  Store,
} from "lucide-react";

interface LicenseSummary {
  status: string;
  plan: string;
  maxTvs: number;
  maxGuests: number;
  daysRemaining: number | null;
}

export interface FirstRunWizardModalProps {
  isOpen?: boolean;
  variant?: "modal" | "inline";
  initialStep?: "setup" | "license";
  initialSlug?: string | null;
  onComplete?: (slug: string) => void;
  onClose?: () => void;
}

export function FirstRunWizardModal({
  isOpen = true,
  variant = "modal",
  initialStep = "setup",
  initialSlug = null,
  onComplete,
  onClose,
}: FirstRunWizardModalProps) {
  const router = useRouter();
  const [step, setStep] = useState<"setup" | "license">(initialStep);
  const [venueName, setVenueName] = useState("");
  const [venueType, setVenueType] = useState<"bar" | "party">("bar");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [createdSlug, setCreatedSlug] = useState<string>(initialSlug ?? "");
  const [machineId, setMachineId] = useState<string>("");
  const [licenseInfo, setLicenseInfo] = useState<LicenseSummary | null>(null);
  const [licenseKeyInput, setLicenseKeyInput] = useState("");

  const [submittingSetup, setSubmittingSetup] = useState(false);
  const [activatingLicense, setActivatingLicense] = useState(false);
  const [copiedMachineId, setCopiedMachineId] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [licenseSuccess, setLicenseSuccess] = useState<string | null>(null);

  const fetchLicenseSummary = useCallback(async () => {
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
        license?: LicenseSummary;
      };
      if (data.ok) {
        if (typeof data.machineId === "string") {
          setMachineId(data.machineId);
        }
        if (data.license) {
          setLicenseInfo(data.license);
        }
      }
    } catch {
      // Non-blocking: user can still enter the panel on trial
    }
  }, []);

  useEffect(() => {
    if (isOpen && step === "license" && !machineId) {
      void fetchLicenseSummary();
    }
  }, [isOpen, step, machineId, fetchLicenseSummary]);

  if (!isOpen) {
    return null;
  }

  async function handleSetupSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!venueName.trim()) {
      setError("Ingresá el nombre de tu bar o evento.");
      return;
    }
    if (!email.trim() || !email.includes("@")) {
      setError("Ingresá un email válido para el administrador.");
      return;
    }
    if (password.trim().length < 6) {
      setError("La contraseña debe tener al menos 6 caracteres.");
      return;
    }

    setSubmittingSetup(true);
    try {
      const res = await fetch("/api/local/auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "setup",
          venueName: venueName.trim(),
          venueType,
          email: email.trim(),
          password: password.trim(),
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        slug?: string;
        user?: { venueSlug?: string };
      };

      if (!res.ok || !data.ok) {
        setError(data.error || "No se pudo completar la configuración inicial.");
        return;
      }

      const resolvedSlug = data.slug || data.user?.venueSlug || "mi-local";
      setCreatedSlug(resolvedSlug);
      await fetchLicenseSummary();
      setStep("license");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Error de conexión al guardar la configuración inicial.",
      );
    } finally {
      setSubmittingSetup(false);
    }
  }

  async function handleCopyMachineId() {
    if (!machineId) return;
    setError(null);
    try {
      await navigator.clipboard.writeText(machineId);
      setCopiedMachineId(true);
      setTimeout(() => setCopiedMachineId(false), 2000);
    } catch {
      setError("No se pudo copiar el ID de equipo. Seleccionalo manualmente.");
    }
  }

  async function handleActivateLicense(e: React.FormEvent) {
    e.preventDefault();
    const cleanedKey = licenseKeyInput.trim();
    if (!cleanedKey) {
      setError("Pegá la clave de licencia PPL1 que te envió el vendedor.");
      return;
    }

    setActivatingLicense(true);
    setError(null);
    setLicenseSuccess(null);

    try {
      const res = await fetch("/api/local/license", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ licenseKey: cleanedKey }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        license?: LicenseSummary;
      };

      if (!res.ok || !data.ok || !data.license) {
        setError(data.error || "La clave ingresada no es válida para este equipo.");
        return;
      }

      setLicenseInfo(data.license);
      setLicenseKeyInput("");
      setLicenseSuccess(
        `¡Licencia activada! Plan ${data.license.plan === "lifetime" ? "De por vida" : "Mensual"} · ${data.license.maxTvs} TV(s) · ${data.license.maxGuests} invitados.`,
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Error inesperado al activar la licencia.",
      );
    } finally {
      setActivatingLicense(false);
    }
  }

  function handleFinish() {
    const targetSlug = createdSlug || "mi-local";
    if (onComplete) {
      onComplete(targetSlug);
      return;
    }
    router.push(`/panel/${targetSlug}`);
    router.refresh();
  }

  const isDemoBlocked =
    Boolean((licenseInfo as { clockRollbackDetected?: boolean } | null)?.clockRollbackDetected) ||
    licenseInfo?.status === "expired" ||
    licenseInfo?.status === "invalid";
  const isPaidActive = licenseInfo?.status === "active";

  const card = (
    <div
      role="dialog"
      aria-modal={variant === "modal"}
      aria-labelledby="first-run-wizard-title"
      className="w-full max-w-xl rounded-2xl card-panel border border-th-border bg-th-card text-th-text shadow-2xl overflow-hidden"
    >
      {/* Header */}
      <div className="px-6 py-5 bg-th-shell border-b border-th-border flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="size-10 rounded-xl bg-th-accent-soft border border-th-accent/30 text-th-accent flex items-center justify-center shrink-0">
            <Sparkles className="size-5" />
          </div>
          <div>
            <h2
              id="first-run-wizard-title"
              className="font-display text-lg font-bold text-th-text tracking-tight"
            >
              {step === "setup"
                ? "Bienvenido a PonelePlay Local"
                : isPaidActive
                  ? "¡Licencia activada!"
                  : "Activá tu licencia o usá la Demo de 7 días"}
            </h2>
            <p className="text-xs text-th-text-2 mt-0.5">
              {step === "setup"
                ? "100 % local en esta PC (sin internet ni nube). Esta contraseña protege tu panel del Wi-Fi de los clientes."
                : "Pegá tu clave PPL1 offline o probá el sistema gratis durante 1 semana (1 TV · 15 invitados)."}
            </p>
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar asistente"
            className="text-xs font-mono text-th-muted hover:text-th-text px-2 py-1 rounded-lg hover:bg-th-recessed transition-colors cursor-pointer"
          >
            Cerrar
          </button>
        )}
      </div>

      {/* Body */}
      <div className="p-6 space-y-5">
        {error && (
          <div className="rounded-xl bg-th-danger-soft border border-th-danger/30 px-3.5 py-2.5 text-xs text-th-danger font-mono">
            {error}
          </div>
        )}

        {step === "setup" ? (
          <form onSubmit={(e) => void handleSetupSubmit(e)} className="space-y-4">
            <div>
              <label htmlFor="wizard-venue-name" className="ui-label font-mono uppercase">
                Nombre del local
              </label>
              <input
                id="wizard-venue-name"
                type="text"
                value={venueName}
                onChange={(e) => setVenueName(e.target.value)}
                disabled={submittingSetup}
                placeholder="Ej: Bar La Esquina"
                className="ui-input h-11 text-sm"
                required
              />
            </div>

            <div>
              <span className="ui-label font-mono uppercase block mb-1.5">
                Modo de funcionamiento
              </span>
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setVenueType("bar")}
                  className={`flex items-center gap-2.5 p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    venueType === "bar"
                      ? "bg-th-accent-soft border-th-accent/40 text-th-text"
                      : "bg-th-recessed border-th-border text-th-text-2 hover:text-th-text"
                  }`}
                >
                  <Store className="size-4 text-th-accent shrink-0" />
                  <div>
                    <div className="text-xs font-bold">Modo Bar</div>
                    <div className="text-[11px] text-th-muted">Tickets y créditos</div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setVenueType("party")}
                  className={`flex items-center gap-2.5 p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    venueType === "party"
                      ? "bg-th-teal-soft border-th-teal/40 text-th-text"
                      : "bg-th-recessed border-th-border text-th-text-2 hover:text-th-text"
                  }`}
                >
                  <PartyPopper className="size-4 text-th-teal shrink-0" />
                  <div>
                    <div className="text-xs font-bold">Modo Fiesta</div>
                    <div className="text-[11px] text-th-muted">Libre sin códigos</div>
                  </div>
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="wizard-owner-email" className="ui-label font-mono uppercase">
                Email del dueño
              </label>
              <input
                id="wizard-owner-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={submittingSetup}
                placeholder="dueno@tubar.com"
                autoComplete="email"
                className="ui-input h-11 font-mono text-xs"
                required
              />
            </div>

            <div>
              <label htmlFor="wizard-owner-password" className="ui-label font-mono uppercase">
                Contraseña (mín. 6 caracteres)
              </label>
              <div className="relative">
                <input
                  id="wizard-owner-password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submittingSetup}
                  placeholder="••••••••"
                  autoComplete="new-password"
                  className="ui-input h-11 pr-11 font-mono text-xs"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  tabIndex={-1}
                  aria-label={showPassword ? "Ocultar contraseña" : "Ver contraseña"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-th-muted hover:text-th-text p-1 cursor-pointer"
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={submittingSetup}
              className="w-full h-11 rounded-xl bg-th-accent hover:bg-th-accent-hover text-white font-semibold text-sm shadow-sm transition-all disabled:opacity-50 cursor-pointer"
            >
              {submittingSetup ? "Creando local..." : "Continuar a licencia / demo"}
            </button>
          </form>
        ) : (
          <div className="space-y-4">
            <div className="rounded-xl bg-th-recessed border border-th-border p-4 flex items-start gap-3">
              <CheckCircle2 className={`size-5 shrink-0 mt-0.5 ${isDemoBlocked ? "text-th-danger" : "text-th-emerald"}`} />
              <div className="space-y-1 text-xs">
                <p className="font-bold text-th-text">
                  {isPaidActive && licenseInfo
                    ? `Licencia ${licenseInfo.plan === "lifetime" ? "De por vida" : "Mensual"} activa`
                    : isDemoBlocked
                      ? "La demo de 7 días venció. Ingresá una clave PPL1 para continuar."
                      : "Demo gratuita de 1 semana (7 días) disponible"}
                </p>
                <p className="text-th-text-2">
                  Límites actuales:{" "}
                  <strong className="text-th-text">{licenseInfo?.maxTvs ?? 1} TV(s)</strong> ·{" "}
                  <strong className="text-th-text">
                    {licenseInfo?.maxGuests ?? 15} invitados por noche
                  </strong>
                  .
                </p>
              </div>
            </div>

            {licenseSuccess && (
              <div className="rounded-xl bg-th-teal-soft border border-th-teal/30 px-3.5 py-2.5 text-xs text-th-text flex items-center gap-2">
                <ShieldCheck className="size-4 text-th-teal shrink-0" />
                <span>{licenseSuccess}</span>
              </div>
            )}

            {/* Machine ID copy box for WhatsApp seller flow */}
            <div className="rounded-xl bg-th-recessed border border-th-border p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-th-text flex items-center gap-1.5">
                  <KeyRound className="size-4 text-th-accent" />
                  ID de este equipo (Machine ID)
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyMachineId()}
                  disabled={!machineId}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-th-card hover:bg-th-hover border border-th-border text-xs font-semibold text-th-text transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {copiedMachineId ? (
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
              <p className="font-mono text-[11px] text-th-text-2 break-all bg-th-card border border-th-border rounded-lg px-3 py-2 select-all">
                {machineId || "Calculando identificador del equipo..."}
              </p>
              <p className="text-[11px] text-th-muted leading-relaxed">
                ¿Ya adquiriste una licencia? Copiá este ID, envialo por WhatsApp al vendedor y pegá tu clave <code className="font-mono">PPL1...</code> acá abajo para activarla 100 % offline.
              </p>
            </div>

            {/* PPL1 key activation or 7-day Demo choice */}
            <form onSubmit={(e) => void handleActivateLicense(e)} className="space-y-2.5">
              <label htmlFor="wizard-license-key" className="ui-label font-mono uppercase">
                Clave de licencia offline (PPL1)
              </label>
              <textarea
                id="wizard-license-key"
                rows={2}
                value={licenseKeyInput}
                onChange={(e) => setLicenseKeyInput(e.target.value)}
                disabled={activatingLicense}
                placeholder="PPL1.eyJ..."
                className="ui-input py-2 font-mono text-xs resize-none"
              />
              <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
                <button
                  type="submit"
                  disabled={activatingLicense || !licenseKeyInput.trim()}
                  className={
                    isPaidActive
                      ? "sm:w-auto px-4 h-10 rounded-xl border border-th-border bg-th-recessed hover:bg-th-hover text-th-text font-semibold text-xs transition-colors disabled:opacity-50 cursor-pointer"
                      : "flex-1 px-4 h-10 rounded-xl bg-th-accent hover:bg-th-accent-hover text-white font-semibold text-xs transition-colors disabled:opacity-50 cursor-pointer"
                  }
                >
                  {activatingLicense ? "Validando..." : "Activar licencia"}
                </button>
                {isPaidActive ? (
                  <button
                    type="button"
                    onClick={handleFinish}
                    className="flex-1 h-10 rounded-xl bg-th-accent hover:bg-th-accent-hover text-white font-semibold text-sm shadow-sm transition-all cursor-pointer"
                  >
                    Ir al Panel
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isDemoBlocked}
                    onClick={handleFinish}
                    className="flex-1 h-10 rounded-xl border border-th-border bg-th-recessed hover:bg-th-hover text-th-text font-semibold text-xs transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    Usar Demo gratis de 1 semana (7 días)
                  </button>
                )}
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  );

  if (variant === "inline") {
    return card;
  }

  return (
    <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
      {card}
    </div>
  );
}

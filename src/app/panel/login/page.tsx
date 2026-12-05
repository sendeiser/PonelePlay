"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, Store } from "lucide-react";
import { FirstRunWizardModal } from "@/components/local/FirstRunWizardModal";
import { ThemeToggle } from "@/components/theme-toggle";

interface RuntimeVenueInfo {
  id: string;
  name: string;
  slug: string;
}

interface RuntimeInfoResponse {
  ok?: boolean;
  runtime?: string;
  setupCompleted?: boolean;
  venue?: RuntimeVenueInfo | null;
}

function LocalPanelLoginContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextParam = searchParams.get("next");
  const pairCodeParam = searchParams.get("pair_code");

  const [checkingRuntime, setCheckingRuntime] = useState(true);
  const [isLocal, setIsLocal] = useState(false);
  const [setupCompleted, setSetupCompleted] = useState(false);
  const [venue, setVenue] = useState<RuntimeVenueInfo | null>(null);

  const [authMode, setAuthMode] = useState<"owner" | "pin">("owner");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [pin, setPin] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/local/runtime-info", { cache: "no-store" })
      .then(async (res) => {
        if (!active) return;
        if (!res.ok) {
          router.replace("/login");
          return;
        }
        const data = (await res.json()) as RuntimeInfoResponse;
        if (!active) return;
        if (!data?.ok || data.runtime !== "local") {
          router.replace("/login");
          return;
        }
        setIsLocal(true);
        setSetupCompleted(Boolean(data.setupCompleted));
        setVenue(data.venue ?? null);
        if (data.setupCompleted) {
          try {
            const authRes = await fetch("/api/local/auth", {
              method: "GET",
              credentials: "same-origin",
              cache: "no-store",
            });
            if (active && authRes?.ok) {
              const authData = (await authRes.json().catch(() => null)) as {
                ok?: boolean;
                user?: { venueSlug?: string };
              } | null;
              if (authData?.ok && authData.user?.venueSlug) {
                const target =
                  nextParam &&
                  nextParam.startsWith("/panel/") &&
                  !nextParam.startsWith("/panel/login")
                    ? nextParam
                    : pairCodeParam
                      ? `/panel/${authData.user.venueSlug}?pair_code=${encodeURIComponent(pairCodeParam)}`
                      : `/panel/${authData.user.venueSlug}`;
                router.replace(target);
                return;
              }
            }
          } catch {
            // Fall through to login form cleanly
          }
        }
        if (active) {
          setCheckingRuntime(false);
        }
      })
      .catch(() => {
        if (active) {
          router.replace("/login");
        }
      });

    return () => {
      active = false;
    };
  }, [router]);

  function resolveRedirectTarget(fallbackSlug?: string | null): string {
    if (
      nextParam &&
      nextParam.startsWith("/panel/") &&
      !nextParam.startsWith("/panel/login")
    ) {
      return nextParam;
    }
    const slug = fallbackSlug || venue?.slug || "mi-local";
    return pairCodeParam
      ? `/panel/${slug}?pair_code=${encodeURIComponent(pairCodeParam)}`
      : `/panel/${slug}`;
  }

  async function handleOwnerLogin(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password.trim()) {
      setError("Completá tu email y contraseña.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/local/auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "login",
          email: email.trim(),
          password: password.trim(),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        user?: { venueSlug?: string };
      };
      if (!res.ok || !data.ok) {
        setError(data.error || "Credenciales inválidas.");
        return;
      }

      router.push(resolveRedirectTarget(data.user?.venueSlug));
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al iniciar sesión.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handlePinLogin(e: React.FormEvent) {
    e.preventDefault();
    const cleanPin = pin.trim();
    if (!/^\d{4,8}$/.test(cleanPin)) {
      setError("El PIN debe tener entre 4 y 8 dígitos.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/local/auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "pin",
          pin: cleanPin,
          venueSlug: venue?.slug,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        user?: { venueSlug?: string };
      };
      if (!res.ok || !data.ok) {
        setError(data.error || "PIN incorrecto.");
        setPin("");
        return;
      }

      router.push(resolveRedirectTarget(data.user?.venueSlug));
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al verificar el PIN.");
    } finally {
      setSubmitting(false);
    }
  }

  if (checkingRuntime || !isLocal) {
    return (
      <div className="text-xs font-mono text-th-text-2">
        Verificando entorno local...
      </div>
    );
  }

  if (!setupCompleted) {
    return (
      <FirstRunWizardModal
        isOpen={true}
        variant="inline"
        onComplete={(slug) => {
          router.push(resolveRedirectTarget(slug));
          router.refresh();
        }}
      />
    );
  }

  return (
    <div className="w-full max-w-md rounded-2xl card-panel border border-th-border bg-th-card text-th-text shadow-2xl overflow-hidden">
      <div className="px-6 py-5 bg-th-shell border-b border-th-border flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="size-10 rounded-xl bg-th-accent-soft border border-th-accent/30 text-th-accent flex items-center justify-center shrink-0">
            <Store className="size-5" />
          </div>
          <div className="min-w-0">
            <h1 className="font-display text-base font-bold text-th-text truncate">
              {venue?.name || "PonelePlay Local"}
            </h1>
            <p className="text-[11px] font-mono text-th-muted">
              100 % local en esta PC · sin internet
            </p>
          </div>
        </div>
        <ThemeToggle variant="compact" />
      </div>

      <div className="p-6 space-y-5">
        {/* Role mode switcher */}
        <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-th-recessed border border-th-border">
          <button
            type="button"
            onClick={() => {
              setAuthMode("owner");
              setError(null);
            }}
            className={`h-9 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
              authMode === "owner"
                ? "bg-th-card text-th-text shadow-xs border border-th-border"
                : "text-th-text-2 hover:text-th-text"
            }`}
          >
            <ShieldCheck className="size-3.5 text-th-accent" />
            <span>Dueño</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setAuthMode("pin");
              setError(null);
            }}
            className={`h-9 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
              authMode === "pin"
                ? "bg-th-card text-th-text shadow-xs border border-th-border"
                : "text-th-text-2 hover:text-th-text"
            }`}
          >
            <KeyRound className="size-3.5 text-th-teal" />
            <span>Personal (PIN)</span>
          </button>
        </div>

        {error && (
          <div className="rounded-xl bg-th-danger-soft border border-th-danger/30 px-3.5 py-2.5 text-xs text-th-danger font-mono">
            {error}
          </div>
        )}

        {authMode === "owner" ? (
          <form onSubmit={(e) => void handleOwnerLogin(e)} className="space-y-4">
            <div>
              <label htmlFor="local-login-email" className="ui-label font-mono uppercase">
                Email
              </label>
              <input
                id="local-login-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={submitting}
                placeholder="dueno@tubar.com"
                autoComplete="email"
                className="ui-input h-11 font-mono text-xs"
                required
              />
            </div>

            <div>
              <label htmlFor="local-login-password" className="ui-label font-mono uppercase">
                Contraseña
              </label>
              <div className="relative">
                <input
                  id="local-login-password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                  placeholder="••••••••"
                  autoComplete="current-password"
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
              disabled={submitting}
              className="w-full h-11 rounded-xl bg-th-accent hover:bg-th-accent-hover text-white font-semibold text-sm shadow-sm transition-all disabled:opacity-50 cursor-pointer"
            >
              {submitting ? "Ingresando..." : "Ingresar al Panel"}
            </button>
          </form>
        ) : (
          <form onSubmit={(e) => void handlePinLogin(e)} className="space-y-4">
            <div>
              <label htmlFor="local-staff-pin" className="ui-label font-mono uppercase">
                PIN de personal (4 a 8 dígitos)
              </label>
              <div className="relative">
                <Lock className="size-4 text-th-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  id="local-staff-pin"
                  type="password"
                  inputMode="numeric"
                  pattern="\d{4,8}"
                  maxLength={8}
                  value={pin}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                  disabled={submitting}
                  placeholder="••••"
                  className="ui-input h-11 pl-10 font-mono text-sm tracking-[0.3em]"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9", "C", "0", "⌫"].map((btn) => (
                <button
                  key={btn}
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setError(null);
                    if (btn === "C") {
                      setPin("");
                    } else if (btn === "⌫") {
                      setPin((prev) => prev.slice(0, -1));
                    } else if (pin.length < 8) {
                      setPin((prev) => prev + btn);
                    }
                  }}
                  className="h-11 rounded-xl bg-th-recessed hover:bg-th-hover border border-th-border text-th-text font-mono text-base font-bold transition-colors cursor-pointer"
                >
                  {btn}
                </button>
              ))}
            </div>

            <button
              type="submit"
              disabled={submitting || pin.length < 4}
              className="w-full h-11 rounded-xl bg-th-accent hover:bg-th-accent-hover text-white font-semibold text-sm shadow-sm transition-all disabled:opacity-50 cursor-pointer"
            >
              {submitting ? "Verificando PIN..." : "Entrar con PIN"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export default function PanelLoginPage() {
  return (
    <main className="min-h-screen flex items-center justify-center bg-th-canvas tech-bg text-th-text p-4 sm:p-8">
      <Suspense fallback={<div className="text-xs font-mono text-th-text-2">Cargando...</div>}>
        <LocalPanelLoginContent />
      </Suspense>
    </main>
  );
}

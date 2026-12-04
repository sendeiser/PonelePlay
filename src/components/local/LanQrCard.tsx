"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { Check, Copy, Download, QrCode, RefreshCw, Wifi } from "lucide-react";

interface RuntimeInfoPayload {
  ok?: boolean;
  runtime?: string;
  lanUrl?: string;
  lanIp?: string;
  lanHosts?: string[];
  port?: number;
}

export interface LanQrCardProps {
  slug: string;
  venueName?: string;
  initialLanUrl?: string | null;
}

export function LanQrCard({ slug, venueName, initialLanUrl = null }: LanQrCardProps) {
  const [lanUrl, setLanUrl] = useState<string | null>(initialLanUrl);
  const [lanHosts, setLanHosts] = useState<string[]>([]);
  const [port, setPort] = useState<number>(3000);
  const [selectedHost, setSelectedHost] = useState<string>("");
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(!initialLanUrl);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRuntimeInfo = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/local/runtime-info", { cache: "no-store" });
      if (!res.ok) {
        throw new Error("No se pudo obtener la IP LAN del servidor local.");
      }
      const data = (await res.json()) as RuntimeInfoPayload;
      if (!data.ok || data.runtime !== "local") {
        throw new Error("El servidor no está ejecutándose en modo local.");
      }
      const detectedPort = typeof data.port === "number" && data.port > 0 ? data.port : 3000;
      const hosts = Array.isArray(data.lanHosts) ? data.lanHosts.filter(Boolean) : [];
      const resolvedUrl =
        data.lanUrl?.trim() ||
        `http://${data.lanIp?.trim() || hosts[0] || "127.0.0.1"}:${detectedPort}`;

      setPort(detectedPort);
      setLanHosts(hosts);
      setLanUrl(resolvedUrl);
      if (data.lanIp && !selectedHost) {
        setSelectedHost(data.lanIp);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error detectando red LAN");
    } finally {
      setLoading(false);
    }
  }, [selectedHost]);

  useEffect(() => {
    void loadRuntimeInfo();
  }, [loadRuntimeInfo]);

  const effectiveBaseUrl = useMemo(() => {
    if (selectedHost) {
      return `http://${selectedHost}:${port}`;
    }
    if (lanUrl) {
      return lanUrl.replace(/\/+$/, "");
    }
    if (typeof window !== "undefined") {
      return window.location.origin;
    }
    return `http://127.0.0.1:${port}`;
  }, [lanUrl, port, selectedHost]);

  const clientLanUrl = useMemo(
    () => `${effectiveBaseUrl}/p/${encodeURIComponent(slug)}`,
    [effectiveBaseUrl, slug],
  );

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(clientLanUrl, {
      margin: 1,
      width: 360,
      color: { dark: "#0a0e17", light: "#ffffff" },
      errorCorrectionLevel: "M",
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl(null);
      });

    return () => {
      active = false;
    };
  }, [clientLanUrl]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(clientLanUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("No se pudo copiar la URL al portapapeles.");
    }
  };

  const handleDownloadSvg = async () => {
    try {
      const svg = await QRCode.toString(clientLanUrl, {
        type: "svg",
        margin: 2,
        width: 480,
        color: { dark: "#0a0e17", light: "#ffffff" },
      });
      const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `qr-lan-${slug}.svg`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      setError("No se pudo generar el archivo SVG del QR.");
    }
  };

  return (
    <section className="card-panel rounded-2xl p-6 flex flex-col justify-between space-y-4">
      <div>
        <div className="flex items-center justify-between gap-2 border-b border-th-border pb-3 mb-4">
          <div className="flex items-center gap-2.5">
            <span className="size-9 rounded-xl bg-th-recessed border border-th-border text-th-teal flex items-center justify-center shrink-0">
              <QrCode className="size-5" />
            </span>
            <div>
              <h3 className="font-display text-sm font-bold text-th-text">
                QR Dinámico Red Local (LAN)
              </h3>
              <p className="text-xs text-th-muted">
                Mostrá este QR en barra o mesas para que los clientes entren por Wi-Fi local.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadRuntimeInfo()}
            disabled={loading}
            className="size-8 rounded-lg bg-th-recessed hover:bg-th-hover border border-th-border text-th-text-2 hover:text-th-text flex items-center justify-center transition-colors cursor-pointer shrink-0 disabled:opacity-50"
            title="Actualizar IP LAN detectada"
            aria-label="Actualizar IP LAN"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>

        <div className="flex flex-col items-center p-4 bg-th-recessed rounded-xl border border-th-border space-y-3">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-th-emerald-soft border border-th-emerald/30 text-th-emerald font-mono text-[11px] font-bold">
            <Wifi className="size-3.5" />
            <span>{venueName ? `${venueName} · Modo Offline LAN` : "Modo Offline LAN"}</span>
          </div>

          {qrDataUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={qrDataUrl}
              alt={`QR LAN para ${slug}`}
              width={176}
              height={176}
              className="size-44 rounded-xl p-2 bg-white border border-slate-200 object-contain shadow-xs"
            />
          ) : (
            <div className="size-44 rounded-xl bg-th-card border border-th-border flex items-center justify-center text-xs font-mono text-th-muted">
              Generando QR...
            </div>
          )}

          <div className="w-full text-center space-y-1">
            <p className="font-mono text-xs text-th-text font-semibold break-all select-all">
              {clientLanUrl}
            </p>
            <p className="text-[11px] text-th-muted">
              La IP puede cambiar si el router reasigna DHCP al reiniciar la PC.
            </p>
          </div>

          {lanHosts.length > 1 && (
            <div className="w-full pt-1">
              <label className="ui-label mb-1">Interfaz de red activa</label>
              <select
                value={selectedHost}
                onChange={(e) => setSelectedHost(e.target.value)}
                className="ui-input font-mono text-xs"
              >
                {lanHosts.map((ip) => (
                  <option key={ip} value={ip}>
                    {ip}:{port}
                  </option>
                ))}
              </select>
            </div>
          )}

          {error && (
            <p className="w-full rounded-lg border border-th-danger/30 bg-th-danger-soft px-3 py-2 text-[11px] font-mono text-th-danger">
              {error}
            </p>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="flex-1 px-3 py-2.5 rounded-xl bg-th-card hover:bg-th-hover border border-th-border text-xs font-mono font-semibold text-th-accent transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          <span>{copied ? "¡URL Copiada!" : "Copiar URL"}</span>
        </button>
        <button
          type="button"
          onClick={() => void handleDownloadSvg()}
          className="flex-1 px-3 py-2.5 rounded-xl bg-th-accent hover:bg-th-accent-hover text-th-on-accent text-xs font-bold font-mono transition-all shadow-sm flex items-center justify-center gap-1.5 cursor-pointer"
        >
          <Download className="size-3.5" />
          <span>Descargar SVG</span>
        </button>
      </div>
    </section>
  );
}

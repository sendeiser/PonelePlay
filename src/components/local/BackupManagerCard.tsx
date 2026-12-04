"use client";

import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Database, Download, Upload } from "lucide-react";

export function BackupManagerCard() {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [confirmingRestore, setConfirmingRestore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleExport = async () => {
    setExporting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/local/backup", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || "No se pudo exportar la base de datos.");
      }

      const blob = await res.blob();
      const disposition = res.headers.get("content-disposition") || "";
      const nameMatch = /filename="?([^"]+)"?/i.exec(disposition);
      const filename = nameMatch?.[1] || "poneleplay-backup.sqlite";

      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);

      setStatusMessage(`Respaldo exportado (${filename}).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Error al exportar respaldo.");
    } finally {
      setExporting(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setSelectedFile(file);
    setConfirmingRestore(false);
    setErrorMessage(null);
    setStatusMessage(null);
  };

  const handleConfirmRestore = async () => {
    if (!selectedFile) return;
    setRestoring(true);
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      const formData = new FormData();
      formData.append("file", selectedFile);

      const res = await fetch("/api/local/backup", {
        method: "POST",
        credentials: "same-origin",
        body: formData,
      });

      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        safetyBackup?: string;
      };

      if (!res.ok || !payload.ok) {
        throw new Error(payload.error || "No se pudo restaurar la base de datos.");
      }

      setConfirmingRestore(false);
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }

      setStatusMessage(
        payload.safetyBackup
          ? `Base restaurada correctamente. Respaldo previo guardado: ${payload.safetyBackup}`
          : "Base de datos restaurada correctamente.",
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Error al restaurar respaldo.");
    } finally {
      setRestoring(false);
    }
  };

  return (
    <section className="card-panel rounded-2xl p-6 flex flex-col justify-between space-y-4">
      <div className="space-y-4">
        <div className="flex items-center gap-2.5 border-b border-th-border pb-3">
          <span className="size-9 rounded-xl bg-th-recessed border border-th-border text-th-accent flex items-center justify-center shrink-0">
            <Database className="size-5" />
          </span>
          <div>
            <h3 className="font-display text-sm font-bold text-th-text">
              Respaldo & Restauración SQLite
            </h3>
            <p className="text-xs text-th-muted">
              Exportá una copia íntegra de tus tracks, playlists y ajustes, o restaurá un archivo previo.
            </p>
          </div>
        </div>

        {/* Export Box */}
        <div className="p-4 bg-th-recessed rounded-xl border border-th-border flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <p className="text-xs font-bold text-th-text">Copia de Seguridad (Hot Backup)</p>
            <p className="text-[11px] text-th-muted mt-0.5">
              Descarga atómica en formato <code className="font-mono">.sqlite</code> sin detener la música.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleExport()}
            disabled={exporting || restoring}
            className="px-4 py-2 rounded-xl bg-th-accent hover:bg-th-accent-hover text-th-on-accent font-mono text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm transition-all disabled:opacity-50 shrink-0 cursor-pointer"
          >
            <Download className="size-3.5" />
            <span>{exporting ? "Exportando..." : "Exportar DB"}</span>
          </button>
        </div>

        {/* Restore Box */}
        <div className="p-4 bg-th-recessed rounded-xl border border-th-border space-y-3">
          <div>
            <p className="text-xs font-bold text-th-text">Restaurar desde Archivo</p>
            <p className="text-[11px] text-th-muted mt-0.5">
              Valida la integridad SQLite y crea un respaldo automático de seguridad antes de reemplazar la base activa.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".sqlite,.db,application/x-sqlite3,application/octet-stream"
              onChange={handleFileChange}
              disabled={restoring}
              className="ui-input text-xs font-mono file:mr-3 file:py-1 file:px-2.5 file:rounded-lg file:border-0 file:text-xs file:font-mono file:font-semibold file:bg-th-card file:text-th-text hover:file:bg-th-hover cursor-pointer"
            />
            {!confirmingRestore && (
              <button
                type="button"
                onClick={() => setConfirmingRestore(true)}
                disabled={!selectedFile || restoring}
                className="px-4 py-2 rounded-xl bg-th-card hover:bg-th-hover border border-th-border text-xs font-mono font-bold text-th-text flex items-center justify-center gap-1.5 transition-colors disabled:opacity-40 shrink-0 cursor-pointer"
              >
                <Upload className="size-3.5" />
                <span>Restaurar DB</span>
              </button>
            )}
          </div>

          {confirmingRestore && selectedFile && (
            <div className="rounded-xl border border-th-amber/40 bg-th-amber-soft p-3 space-y-2.5">
              <div className="flex items-start gap-2 text-xs text-th-amber">
                <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                <span>
                  Se reemplazará la base local con <strong>{selectedFile.name}</strong>. Antes se guardará una copia automática de respaldo.
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleConfirmRestore()}
                  disabled={restoring}
                  className="px-3.5 py-1.5 rounded-lg bg-th-amber text-white font-mono text-xs font-bold hover:opacity-90 transition-opacity disabled:opacity-50 cursor-pointer"
                >
                  {restoring ? "Restaurando..." : "Confirmar Restauración"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingRestore(false)}
                  disabled={restoring}
                  className="px-3 py-1.5 rounded-lg bg-th-card border border-th-border text-th-text-2 font-mono text-xs font-semibold hover:text-th-text cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {statusMessage && (
        <div className="rounded-xl border border-th-emerald/30 bg-th-emerald-soft p-3 text-xs text-th-emerald font-mono flex items-center gap-2">
          <CheckCircle2 className="size-4 shrink-0" />
          <span>{statusMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="rounded-xl border border-th-danger/30 bg-th-danger-soft p-3 text-xs text-th-danger font-mono flex items-center gap-2">
          <AlertTriangle className="size-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}
    </section>
  );
}

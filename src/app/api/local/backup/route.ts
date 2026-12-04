import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextRequest, NextResponse } from "next/server";
import { getLocalDataDir, isLocalRuntime } from "@/lib/local/runtime";
import { closeLocalDb, getLocalDb } from "@/lib/local/db/connection";
import { ensureDbSchemaReady } from "@/lib/local/db/rpc-schema";
import { createHotBackup } from "@/lib/local/db/backup";
import { getLocalSessionFromRequest } from "@/lib/local/auth/session";
import { resolveActiveSessionUser } from "@/lib/local/auth/local-auth-service";

export const dynamic = "force-dynamic";

const SQLITE_MAGIC_BYTES = Buffer.from("SQLite format 3\0", "ascii");
const MIN_SQLITE_BYTES = 100;
let restoreSeq = 0;

function removeSqliteSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    try {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      // Ignore missing sidecars
    }
  }
}

function authorizeOwner(req: NextRequest):
  | { ok: true; db: DatabaseSync }
  | { ok: false; response: NextResponse } {
  const db = getLocalDb();
  ensureDbSchemaReady(db);

  const sessionPayload = getLocalSessionFromRequest(req);
  const activeUser = sessionPayload ? resolveActiveSessionUser(sessionPayload, db) : null;
  if (!sessionPayload || !activeUser) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "Authentication required" },
        { status: 401 },
      ),
    };
  }

  if (activeUser.role !== "owner") {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "Owner permission required" },
        { status: 403 },
      ),
    };
  }

  return { ok: true, db };
}

async function readUploadedSqliteBytes(req: NextRequest): Promise<Buffer | null> {
  const contentType = (req.headers.get("content-type") || "").toLowerCase();

  if (contentType.includes("multipart/form-data")) {
    const formData = await req.formData();
    const fileEntry = formData.get("file");
    if (!fileEntry || typeof (fileEntry as Blob).arrayBuffer !== "function") {
      return null;
    }
    const ab = await (fileEntry as Blob).arrayBuffer();
    return Buffer.from(ab);
  }

  const ab = await req.arrayBuffer();
  return Buffer.from(ab);
}

function validateSqliteHeader(bytes: Buffer): boolean {
  return (
    bytes.length >= MIN_SQLITE_BYTES &&
    bytes.subarray(0, SQLITE_MAGIC_BYTES.length).equals(SQLITE_MAGIC_BYTES)
  );
}

function verifySqliteQuickCheck(sqlitePath: string): boolean {
  let probeDb: DatabaseSync | null = null;
  try {
    probeDb = new DatabaseSync(sqlitePath, { timeout: 2000 });
    const row = probeDb.prepare("PRAGMA quick_check(1)").get() as
      | { quick_check?: string }
      | undefined;
    return row?.quick_check === "ok";
  } catch {
    return false;
  } finally {
    if (probeDb?.isOpen) {
      try {
        probeDb.close();
      } catch {
        // Ignore close error on probe DB
      }
    }
    removeSqliteSidecars(sqlitePath);
  }
}

export async function GET(req: NextRequest) {
  if (!isLocalRuntime()) {
    return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  }

  const auth = authorizeOwner(req);
  if (!auth.ok) {
    return auth.response;
  }

  const dataDir = getLocalDataDir();
  const backupsDir = path.join(dataDir, "backups");
  const tempExportPath = path.join(
    backupsDir,
    `.export-${process.pid}-${Date.now()}-${++restoreSeq}.sqlite`,
  );

  try {
    await createHotBackup(auth.db, tempExportPath);
    const bytes = fs.readFileSync(tempExportPath);
    if (!validateSqliteHeader(bytes)) {
      return NextResponse.json(
        { ok: false, error: "El respaldo generado no es un archivo SQLite válido." },
        { status: 500 },
      );
    }

    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/x-sqlite3",
        "Content-Disposition": 'attachment; filename="poneleplay-backup.sqlite"',
        "Content-Length": String(bytes.length),
        "Cache-Control": "no-store, max-age=0",
      },
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "No se pudo generar el respaldo.",
      },
      { status: 500 },
    );
  } finally {
    fs.rmSync(tempExportPath, { force: true });
    removeSqliteSidecars(tempExportPath);
  }
}

export async function POST(req: NextRequest) {
  if (!isLocalRuntime()) {
    return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  }

  const auth = authorizeOwner(req);
  if (!auth.ok) {
    return auth.response;
  }

  let uploadedBytes: Buffer | null;
  try {
    uploadedBytes = await readUploadedSqliteBytes(req);
  } catch {
    return NextResponse.json(
      { ok: false, error: "No se pudo leer el archivo subido." },
      { status: 400 },
    );
  }

  if (!uploadedBytes || !validateSqliteHeader(uploadedBytes)) {
    return NextResponse.json(
      {
        ok: false,
        error: "Archivo inválido: debe comenzar con la firma SQLite format 3.",
      },
      { status: 400 },
    );
  }

  const dataDir = getLocalDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const backupsDir = path.join(dataDir, "backups");
  fs.mkdirSync(backupsDir, { recursive: true });

  const seq = ++restoreSeq;
  const stagingPath = path.join(
    dataDir,
    `.restore-staging-${process.pid}-${Date.now()}-${seq}.sqlite`,
  );

  try {
    fs.writeFileSync(stagingPath, uploadedBytes);

    if (!verifySqliteQuickCheck(stagingPath)) {
      return NextResponse.json(
        {
          ok: false,
          error: "El archivo SQLite está corrupto o falló la verificación de integridad.",
        },
        { status: 400 },
      );
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safetyPath = path.join(backupsDir, `pre-restore-${stamp}-${seq}.sqlite`);
    await createHotBackup(auth.db, safetyPath);

    const targetDbPath = path.join(dataDir, "poneleplay.db");
    closeLocalDb();
    removeSqliteSidecars(targetDbPath);

    try {
      fs.renameSync(stagingPath, targetDbPath);
    } catch (renameErr) {
      if (fs.existsSync(safetyPath) && !fs.existsSync(targetDbPath)) {
        fs.copyFileSync(safetyPath, targetDbPath);
      }
      throw renameErr;
    }

    removeSqliteSidecars(targetDbPath);
    const reopened = getLocalDb();
    ensureDbSchemaReady(reopened);

    return NextResponse.json({
      ok: true,
      restored: true,
      safetyBackup: path.basename(safetyPath),
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "No se pudo restaurar la base de datos.",
      },
      { status: 500 },
    );
  } finally {
    fs.rmSync(stagingPath, { force: true });
    removeSqliteSidecars(stagingPath);
  }
}

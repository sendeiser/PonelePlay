#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LICENSE_KEY_PREFIX = "PPL1";
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ALLOWED_PLANS = new Set(["monthly", "lifetime"]);

/**
 * Generates an Ed25519 keypair in an external directory (`private.pem` and `public.pem`).
 * Refuses to overwrite existing keys unless `options.force === true`.
 */
export function generateKeypairFiles(outDir, options = {}) {
  const cleanDir = typeof outDir === "string" ? outDir.trim() : "";
  if (!cleanDir) {
    throw new Error("Debe indicar --out-dir <directorio> para guardar las llaves.");
  }

  const resolvedDir = path.resolve(cleanDir);
  const privateKeyPath = path.join(resolvedDir, "private.pem");
  const publicKeyPath = path.join(resolvedDir, "public.pem");

  if (!options.force) {
    if (fs.existsSync(privateKeyPath) || fs.existsSync(publicKeyPath)) {
      throw new Error(
        `Ya existen archivos de llave en "${resolvedDir}". Use --force si realmente desea sobrescribirlos.`,
      );
    }
  }

  fs.mkdirSync(resolvedDir, { recursive: true });

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  fs.writeFileSync(privateKeyPath, privateKeyPem, { encoding: "utf8", mode: 0o600 });
  fs.writeFileSync(publicKeyPath, publicKeyPem, { encoding: "utf8" });

  return {
    outDir: resolvedDir,
    privateKeyPath,
    publicKeyPath,
    publicKeyPem,
  };
}

function parsePositiveInt(value, fieldName) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`El campo "${fieldName}" debe ser un entero positivo (>= 1).`);
  }
  return num;
}

/**
 * Signs an offline `PPL1.<payload_b64url>.<sig_b64url>` license token using an Ed25519 private key.
 */
export function issueLicenseToken(options) {
  if (!options || typeof options !== "object") {
    throw new Error("Opciones de emisión inválidas.");
  }

  let pem = typeof options.privateKeyPem === "string" ? options.privateKeyPem.trim() : "";
  if (!pem && typeof options.privateKeyPath === "string" && options.privateKeyPath.trim()) {
    const resolvedKeyPath = path.resolve(options.privateKeyPath.trim());
    if (!fs.existsSync(resolvedKeyPath)) {
      throw new Error(`No se encontró la llave privada en "${resolvedKeyPath}".`);
    }
    pem = fs.readFileSync(resolvedKeyPath, "utf8").trim();
  }

  if (!pem) {
    throw new Error("Debe proporcionar una llave privada (--key <priv.pem>).");
  }

  const keyObj = crypto.createPrivateKey(pem);
  if (keyObj.asymmetricKeyType !== "ed25519") {
    throw new Error("La llave privada debe ser de tipo Ed25519.");
  }

  const machineId =
    typeof options.machineId === "string" ? options.machineId.trim().toLowerCase() : "";
  if (!machineId) {
    throw new Error("Debe indicar --machine <machineId>.");
  }

  const plan = typeof options.plan === "string" ? options.plan.trim().toLowerCase() : "";
  if (!ALLOWED_PLANS.has(plan)) {
    throw new Error(`Plan inválido "${options.plan}". Valores permitidos: monthly, lifetime.`);
  }

  const maxTvs = parsePositiveInt(options.maxTvs, "maxTvs");
  const maxGuests = parsePositiveInt(options.maxGuests, "maxGuests");

  const issuedAt =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? Math.floor(options.nowMs)
      : Date.now();

  let expiresAt = null;
  if (plan === "monthly") {
    const days =
      options.days === undefined || options.days === null || options.days === ""
        ? 30
        : parsePositiveInt(options.days, "days");
    expiresAt = issuedAt + days * MS_PER_DAY;
  }

  const payload = {
    v: 1,
    licenseId:
      typeof options.licenseId === "string" && options.licenseId.trim()
        ? options.licenseId.trim()
        : crypto.randomUUID(),
    plan,
    machineId,
    issuedAt,
    expiresAt,
    limits: {
      maxTvs,
      maxGuests,
    },
  };

  const payloadB64Url = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = Buffer.from(`${LICENSE_KEY_PREFIX}.${payloadB64Url}`, "utf8");
  const sigB64Url = crypto.sign(null, signingInput, keyObj).toString("base64url");
  const token = `${LICENSE_KEY_PREFIX}.${payloadB64Url}.${sigB64Url}`;

  return { token, payload };
}

function parseCliFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      throw new Error(`Argumento inesperado: "${arg}".`);
    }
    const eqIndex = arg.indexOf("=");
    if (eqIndex !== -1) {
      const key = arg.slice(2, eqIndex);
      const val = arg.slice(eqIndex + 1);
      flags[key] = val;
      continue;
    }
    const key = arg.slice(2);
    if (key === "force" || key === "json" || key === "help") {
      flags[key] = true;
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Falta valor para la opción --${key}.`);
    }
    flags[key] = next;
    i += 1;
  }
  return flags;
}

function printHelp() {
  console.log(`PonelePlay Offline License CLI (Ed25519 / PPL1)

Comandos:
  keygen --out-dir <dir> [--force]
    Genera un par de llaves Ed25519 (private.pem y public.pem) fuera del repositorio.

  sign --key <priv.pem> --machine <id> --plan <monthly|lifetime> [--days <n>] --max-tvs <n> --max-guests <n> [--json]
    Firma una clave de licencia offline PPL1 vinculada al machineId del equipo.
`);
}

export function runCli(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return 0;
  }

  const flags = parseCliFlags(rest);
  if (flags.help) {
    printHelp();
    return 0;
  }

  if (command === "keygen") {
    const result = generateKeypairFiles(flags["out-dir"], {
      force: Boolean(flags.force),
    });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
      return 0;
    }
    console.log(`Par de llaves Ed25519 generado en: ${result.outDir}`);
    console.log(`- Llave privada (guardar fuera del repo): ${result.privateKeyPath}`);
    console.log(`- Llave pública (SPKI PEM): ${result.publicKeyPath}`);
    console.log("\nLlave pública para EMBEDDED_PUBLIC_KEY_PEM o PONELEPLAY_LICENSE_PUBKEY_PEM:");
    console.log(result.publicKeyPem.trim());
    return 0;
  }

  if (command === "sign") {
    const { token, payload } = issueLicenseToken({
      privateKeyPath: flags.key,
      machineId: flags.machine,
      plan: flags.plan,
      days: flags.days,
      maxTvs: flags["max-tvs"],
      maxGuests: flags["max-guests"],
    });

    if (flags.json) {
      console.log(JSON.stringify({ ok: true, token, payload }, null, 2));
      return 0;
    }

    console.log(`Licencia emitida (${payload.plan}):`);
    console.log(`- Machine ID: ${payload.machineId}`);
    console.log(
      `- Expira: ${payload.expiresAt === null ? "Nunca (lifetime)" : new Date(payload.expiresAt).toISOString()}`,
    );
    console.log(`- Límites: ${payload.limits.maxTvs} TV(s), ${payload.limits.maxGuests} invitados`);
    console.log("");
    console.log(token);
    return 0;
  }

  throw new Error(`Comando desconocido: "${command}". Use --help para ver las opciones.`);
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === "win32"
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isExecutedDirectly()) {
  try {
    const code = runCli();
    process.exitCode = code;
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOOK_STATE_KEY = "__poneleplayLocalTsHookRegistered";
const serverDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(serverDir, "..");

function resolveTsExtensionCandidate(basePath) {
  const candidates = [
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.mts`,
    `${basePath}.mjs`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
    path.join(basePath, "index.mjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function isProjectSourceFile(filePath) {
  const normalized = path.resolve(filePath);
  if (normalized.includes(`${path.sep}node_modules${path.sep}`)) {
    return false;
  }
  const srcPrefix = path.join(projectRoot, "src") + path.sep;
  const serverPrefix = path.join(projectRoot, "server") + path.sep;
  return normalized.startsWith(srcPrefix) || normalized.startsWith(serverPrefix);
}

function ensureNodeTsHooks() {
  if (process.env.VITEST || globalThis[HOOK_STATE_KEY]) {
    return;
  }
  if (typeof registerHooks !== "function") {
    return;
  }
  globalThis[HOOK_STATE_KEY] = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        context.parentURL?.startsWith("file:") &&
        isProjectSourceFile(fileURLToPath(context.parentURL))
      ) {
        if (specifier.startsWith("@/")) {
          const target = path.join(projectRoot, "src", specifier.slice(2));
          const resolved = resolveTsExtensionCandidate(target);
          if (resolved) {
            return nextResolve(pathToFileURL(resolved).href, context);
          }
        }

        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          !path.extname(specifier)
        ) {
          const parentPath = fileURLToPath(context.parentURL);
          const target = path.resolve(path.dirname(parentPath), specifier);
          const resolved = resolveTsExtensionCandidate(target);
          if (resolved) {
            return nextResolve(pathToFileURL(resolved).href, context);
          }
        }
      }

      return nextResolve(specifier, context);
    },
  });
}

const lanInfoMjsPath = path.join(projectRoot, "src", "lib", "local", "network", "lan-info.mjs");
const lanInfoTsPath = path.join(projectRoot, "src", "lib", "local", "network", "lan-info.ts");
const useCompiledMjs = fs.existsSync(lanInfoMjsPath);

if (!useCompiledMjs) {
  ensureNodeTsHooks();
}

const lanInfo = await import(
  pathToFileURL(useCompiledMjs ? lanInfoMjsPath : lanInfoTsPath).href
);

export const pickPreferredLanIp = lanInfo.pickPreferredLanIp;
export const findAvailablePort = lanInfo.findAvailablePort;
export const startLocalServer = lanInfo.startLocalServer;

function readCliFlag(name) {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

const isMainEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainEntry) {
  const portFlag = readCliFlag("port");
  const dataDirFlag = readCliFlag("data-dir");
  const parsedPort = portFlag !== undefined ? Number(portFlag) : undefined;

  const handle = await startLocalServer({
    ...(parsedPort !== undefined && Number.isFinite(parsedPort)
      ? { port: parsedPort }
      : {}),
    ...(dataDirFlag ? { dataDir: dataDirFlag } : {}),
  });

  console.log(`[PonelePlay Local] Ready on ${handle.lanUrl} (port ${handle.port})`);

  let exiting = false;
  const gracefulExit = async () => {
    if (exiting) return;
    exiting = true;
    try {
      await handle.shutdown();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void gracefulExit());
  process.on("SIGTERM", () => void gracefulExit());
}

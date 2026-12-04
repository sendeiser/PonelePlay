import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_RUNTIME_PACKAGES = ["ws", "bonjour-service"];

function copyDirClean(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, dereference: true });
}

function findStandaloneAppRoot(standaloneRoot) {
  if (
    fs.existsSync(path.join(standaloneRoot, "server.js")) &&
    fs.existsSync(path.join(standaloneRoot, ".next"))
  ) {
    return standaloneRoot;
  }

  const queue = [standaloneRoot];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".next") {
        continue;
      }
      const candidate = path.join(current, entry.name);
      if (
        fs.existsSync(path.join(candidate, "server.js")) &&
        fs.existsSync(path.join(candidate, ".next"))
      ) {
        return candidate;
      }
      queue.push(candidate);
    }
  }

  return standaloneRoot;
}

function copyPackageWithDeps(pkgName, rootNodeModules, destNodeModules, visited) {
  if (visited.has(pkgName)) return;
  visited.add(pkgName);

  const srcPkgDir = path.join(rootNodeModules, pkgName);
  const destPkgDir = path.join(destNodeModules, pkgName);
  if (!fs.existsSync(srcPkgDir)) {
    return;
  }

  if (!fs.existsSync(destPkgDir)) {
    copyDirClean(srcPkgDir, destPkgDir);
  }

  const pkgJsonPath = path.join(srcPkgDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    return;
  }

  try {
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    const deps = Object.keys(pkgJson.dependencies || {});
    for (const dep of deps) {
      copyPackageWithDeps(dep, rootNodeModules, destNodeModules, visited);
    }
  } catch {
    // Ignore malformed transitive package.json
  }
}

/**
 * Prepares `desktop/resources/app-server/` from a Next.js standalone build
 * (`NEXT_OUTPUT_STANDALONE=true npm run build`) together with `server/` and
 * local/sync runtime modules needed by `server/local-server.mjs`.
 */
export async function prepareStandalone(options = {}) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const desktopDir = path.resolve(scriptDir, "..");
  const projectRoot = path.resolve(options.projectRoot ?? path.resolve(desktopDir, ".."));
  const outputDir = path.resolve(
    options.outputDir ?? path.join(desktopDir, "resources", "app-server"),
  );

  const standaloneDir = path.join(projectRoot, ".next", "standalone");
  if (!fs.existsSync(standaloneDir)) {
    throw new Error(
      `Next.js standalone output not found at "${standaloneDir}". Run "NEXT_OUTPUT_STANDALONE=true npm run build" first.`,
    );
  }

  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });

  // 1. Copy Next.js standalone output (server.js, .next/, node_modules/, package.json)
  // If Next nested the standalone root due to workspace/worktree lockfiles, unwrap it cleanly.
  const standaloneAppRoot = findStandaloneAppRoot(standaloneDir);
  copyDirClean(standaloneAppRoot, outputDir);

  const hoistedNodeModules = path.join(standaloneDir, "node_modules");
  if (standaloneAppRoot !== standaloneDir && fs.existsSync(hoistedNodeModules)) {
    copyDirClean(hoistedNodeModules, path.join(outputDir, "node_modules"));
  }

  // 2. Copy .next/static -> <outputDir>/.next/static
  const staticSrc = path.join(projectRoot, ".next", "static");
  if (fs.existsSync(staticSrc)) {
    copyDirClean(staticSrc, path.join(outputDir, ".next", "static"));
  }

  // 3. Copy public/ -> <outputDir>/public
  const publicSrc = path.join(projectRoot, "public");
  if (fs.existsSync(publicSrc)) {
    copyDirClean(publicSrc, path.join(outputDir, "public"));
  }

  // 4. Copy server/ -> <outputDir>/server
  const serverSrc = path.join(projectRoot, "server");
  if (!fs.existsSync(serverSrc)) {
    throw new Error(`Missing local server directory at "${serverSrc}".`);
  }
  copyDirClean(serverSrc, path.join(outputDir, "server"));

  // 5. Copy local/sync TypeScript runtime helpers used by server/local-server.mjs
  for (const relDir of ["src/lib/local", "src/lib/sync"]) {
    const srcDir = path.join(projectRoot, relDir);
    if (fs.existsSync(srcDir)) {
      copyDirClean(srcDir, path.join(outputDir, relDir));
    }
  }

  // 6. Ensure server-only runtime npm dependencies are present in app-server/node_modules
  const rootNodeModules = path.join(projectRoot, "node_modules");
  const destNodeModules = path.join(outputDir, "node_modules");
  if (fs.existsSync(rootNodeModules)) {
    fs.mkdirSync(destNodeModules, { recursive: true });
    const visited = new Set();
    for (const pkgName of SERVER_RUNTIME_PACKAGES) {
      copyPackageWithDeps(pkgName, rootNodeModules, destNodeModules, visited);
    }
  }

  return {
    projectRoot,
    outputDir,
  };
}

const isMainEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainEntry) {
  const result = await prepareStandalone();
  console.log(`[prepare-standalone] Packaged app-server ready at ${result.outputDir}`);
}

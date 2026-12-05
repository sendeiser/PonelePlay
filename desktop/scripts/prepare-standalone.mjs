import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_RUNTIME_PACKAGES = ["ws", "bonjour-service"];
const RUNTIME_LIB_SUBDIRS = ["src/lib/local", "src/lib/sync", "src/lib/domain"];

function copyDirClean(src, dest, options = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, {
    recursive: true,
    dereference: true,
    ...options,
  });
}

function shouldIncludeRuntimeLibEntry(srcPath) {
  const normalized = path.resolve(srcPath);
  const parts = normalized.split(path.sep);
  if (parts.includes("__tests__")) {
    return false;
  }
  const base = path.basename(normalized);
  if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(base)) {
    return false;
  }
  return true;
}

function loadTypeScriptCompiler(projectRoot) {
  const candidates = [
    path.join(projectRoot, "package.json"),
    fileURLToPath(import.meta.url),
  ];
  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor);
      const ts = req("typescript");
      if (ts && typeof ts.transpileModule === "function") {
        return ts;
      }
    } catch {
      // Try next anchor
    }
  }
  throw new Error("Could not load TypeScript compiler to transpile local server runtime modules.");
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function resolveCompiledModuleSpecifier(specifier, sourceFilePath, outputDir) {
  if (typeof specifier !== "string" || !specifier) {
    return specifier;
  }

  let targetBase = null;
  if (specifier.startsWith("@/")) {
    targetBase = path.join(outputDir, "src", specifier.slice(2));
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    targetBase = path.resolve(path.dirname(sourceFilePath), specifier);
  } else {
    return specifier;
  }

  const strippedBase = targetBase.replace(/\.(mts|ts|mjs|js)$/i, "");
  const candidates = [
    { src: `${strippedBase}.mjs`, out: `${strippedBase}.mjs` },
    { src: `${strippedBase}.mts`, out: `${strippedBase}.mjs` },
    { src: `${strippedBase}.ts`, out: `${strippedBase}.mjs` },
    { src: `${strippedBase}.js`, out: `${strippedBase}.js` },
    { src: path.join(strippedBase, "index.mjs"), out: path.join(strippedBase, "index.mjs") },
    { src: path.join(strippedBase, "index.mts"), out: path.join(strippedBase, "index.mjs") },
    { src: path.join(strippedBase, "index.ts"), out: path.join(strippedBase, "index.mjs") },
    { src: path.join(strippedBase, "index.js"), out: path.join(strippedBase, "index.js") },
  ];

  let resolvedOut = null;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate.src) && fs.statSync(candidate.src).isFile()) {
      resolvedOut = candidate.out;
      break;
    }
  }

  if (!resolvedOut) {
    return specifier;
  }

  let rel = path.relative(path.dirname(sourceFilePath), resolvedOut).replace(/\\/g, "/");
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  return rel;
}

function createRewriteImportsTransformer(ts, sourceFilePath, outputDir) {
  return (context) => {
    const rewriteLiteral = (literalNode) => {
      const nextText = resolveCompiledModuleSpecifier(
        literalNode.text,
        sourceFilePath,
        outputDir,
      );
      if (nextText === literalNode.text) {
        return literalNode;
      }
      return ts.factory.createStringLiteral(nextText);
    };

    const visit = (node) => {
      if (
        ts.isImportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const nextSpec = rewriteLiteral(node.moduleSpecifier);
        if (nextSpec !== node.moduleSpecifier) {
          return ts.factory.updateImportDeclaration(
            node,
            node.modifiers,
            node.importClause,
            nextSpec,
            node.attributes,
          );
        }
      }

      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const nextSpec = rewriteLiteral(node.moduleSpecifier);
        if (nextSpec !== node.moduleSpecifier) {
          return ts.factory.updateExportDeclaration(
            node,
            node.modifiers,
            node.isTypeOnly,
            node.exportClause,
            nextSpec,
            node.attributes,
          );
        }
      }

      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const nextArg = rewriteLiteral(node.arguments[0]);
        if (nextArg !== node.arguments[0]) {
          return ts.factory.updateCallExpression(
            node,
            node.expression,
            node.typeArguments,
            [nextArg, ...node.arguments.slice(1)],
          );
        }
      }

      return ts.visitEachChild(node, visit, context);
    };

    return (sourceFile) => ts.visitNode(sourceFile, visit);
  };
}

function transpileRuntimeTreeToMjs(projectRoot, outputDir) {
  const ts = loadTypeScriptCompiler(projectRoot);
  const srcRoot = path.join(outputDir, "src");
  const allFiles = listFilesRecursive(srcRoot);
  const tsFiles = allFiles.filter(
    (filePath) =>
      /\.(mts|ts)$/i.test(filePath) && !/\.d\.(mts|ts)$/i.test(filePath),
  );

  for (const tsFile of tsFiles) {
    const sourceText = fs.readFileSync(tsFile, "utf8");
    const result = ts.transpileModule(sourceText, {
      fileName: tsFile,
      reportDiagnostics: true,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        esModuleInterop: true,
        verbatimModuleSyntax: false,
        sourceMap: false,
        removeComments: false,
      },
      transformers: {
        after: [createRewriteImportsTransformer(ts, tsFile, outputDir)],
      },
    });

    const outMjsPath = tsFile.replace(/\.(mts|ts)$/i, ".mjs");
    fs.writeFileSync(outMjsPath, result.outputText, "utf8");
  }

  // Remove all TypeScript sources (.ts/.mts/.tsx/.d.ts) so app-server runs with zero runtime .ts files
  for (const filePath of allFiles) {
    if (/\.(mts|ts|tsx)$/i.test(filePath)) {
      fs.rmSync(filePath, { force: true });
    }
  }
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
 * transpiled `.mjs` local/sync/domain runtime modules needed by `server/local-server.mjs`.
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
  for (const strayDir of [".worktrees", ".superpowers"]) {
    fs.rmSync(path.join(outputDir, strayDir), { recursive: true, force: true });
  }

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

  // 5. Copy & transpile src/lib/{local,sync,domain} to plain Node .mjs modules
  for (const relDir of RUNTIME_LIB_SUBDIRS) {
    const srcDir = path.join(projectRoot, relDir);
    if (fs.existsSync(srcDir)) {
      copyDirClean(srcDir, path.join(outputDir, relDir), {
        filter: shouldIncludeRuntimeLibEntry,
      });
    }
  }
  transpileRuntimeTreeToMjs(projectRoot, outputDir);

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

/**
 * Runs a desktop-configured Next.js standalone build (`NEXT_OUTPUT_STANDALONE=true`
 * & `NEXT_PUBLIC_PONELEPLAY_RUNTIME=local`) and prepares `desktop/resources/app-server/`.
 */
export async function buildDesktopStandalone(options = {}) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const desktopDir = path.resolve(scriptDir, "..");
  const projectRoot = path.resolve(options.projectRoot ?? path.resolve(desktopDir, ".."));

  execFileSync("npm", ["run", "build"], {
    cwd: projectRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      NEXT_OUTPUT_STANDALONE: "true",
      NEXT_PUBLIC_PONELEPLAY_RUNTIME: "local",
    },
  });

  return prepareStandalone({
    projectRoot,
    outputDir: options.outputDir,
  });
}

const isMainEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainEntry) {
  const shouldBuild = process.argv.includes("--build");
  const result = shouldBuild
    ? await buildDesktopStandalone()
    : await prepareStandalone();
  console.log(`[prepare-standalone] Packaged app-server ready at ${result.outputDir}`);
}

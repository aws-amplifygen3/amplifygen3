import fs from "fs-extra";
import * as path from "path";
import { fileURLToPath } from "node:url";
import { createRequire, builtinModules } from "node:module";
import { build as esbuildBuild } from "esbuild";
import { nodeFileTrace } from "@vercel/nft";
import { bundleProxyEntrypoint } from "@aws-amplifygen3/nodejs-server-runtime/builder";
import { AstroBuildOutput } from "../types/astro_types.js";
import { isStaticBuildOutput } from "./build_output.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIDDLEWARE_COMPUTE_NAME = "middleware";
const MIDDLEWARE_HEALTH_PATH = "/__amplify_middleware_health";

/**
 * Resolves a runtime file from runtime/ or ../src/runtime/ relative to callerDir.
 * Throws if the file is not found in any search path.
 */
function resolveRuntimeFile(callerDir: string, filename: string): string {
  // `dist/bundle/runtime/` is where the published package ships these sources (see
  // scripts/esbuild-bundle.ts); the others cover the in-repo layouts. Paths are
  // relative to the caller's directory, which is itself inside `dist/`.
  const searchPaths = [
    "runtime",
    path.join("..", "bundle", "runtime"),
    path.join("..", "runtime"),
    path.join("..", "..", "src", "runtime"),
    path.join("..", "src", "runtime"),
  ];
  const candidates = searchPaths.map((rel) =>
    path.join(callerDir, rel, filename),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Middleware bundling failed: ${filename} not found. ` +
      `Searched: ${candidates.join(", ")}`,
  );
}

/**
 * npm package-name grammar, applied to every specifier the import scan captures.
 *
 * The scan is a regex over JS text, and one pass runs over the COPIED node_modules —
 * minified bundles, where a quote CLOSING one string can look like the quote OPENING
 * a specifier, so the capture becomes a slice of code (`node-fetch-native` alone
 * yielded 7, e.g. `"),w(V.prototype.cancel,`). Each surfaced as a "could not resolve
 * package" warning, burying the ones that matter.
 *
 * Filtering on the grammar cannot hide a real dependency: every publishable name
 * matches it and none of those captures can. Case-insensitive for legacy names.
 */
const PACKAGE_NAME_PATTERN =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;

export function isPackageName(name: string): boolean {
  return (
    name.length > 0 && name.length <= 214 && PACKAGE_NAME_PATTERN.test(name)
  );
}

/**
 * ComputeGenerator transforms SSR routes into Lambda-compatible compute functions.
 *
 * For static-only builds, this generator skips compute generation entirely.
 * For hybrid builds, it bundles the Astro server runtime, creates Lambda entrypoints,
 * and packages all required dependencies.
 */
export class ComputeGenerator {
  private appRoot: string;
  private outputDir: string;
  private computeName: string;

  constructor(appRoot: string, outputDir: string, computeName: string) {
    this.appRoot = appRoot;
    this.outputDir = outputDir;
    this.computeName = computeName;
  }

  /**
   * Generates compute functions for SSR routes.
   * Always creates the compute directory structure with index.js, even for static-only builds.
   * For static-only builds, creates compute directory with index.js entrypoint and a stub server entry.
   * For hybrid builds, generates compute for SSR routes (non-static pages).
   */
  async generateCompute(buildOutput: AstroBuildOutput): Promise<void> {
    const computeDir = path.join(this.outputDir, "compute", this.computeName);
    try {
      await fs.ensureDir(computeDir);
    } catch (error) {
      throw new Error(
        `Cannot create compute directory ${computeDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Always create the Lambda entrypoint (index.js)
    await this.createEntrypoint(computeDir);

    // A stub server entry — and no runtime — for a build that ships no server; it
    // exists only so the entrypoint's import resolves.
    //
    // Exactly the manifest's condition, via the shared helper, because the two must
    // not disagree: the manifest declares `compute["default"]` for ANY build that
    // ships a server, including one with no on-demand routes (prerendered pages plus
    // middleware), and a stub there answers every fallback request with a bare 404.
    if (isStaticBuildOutput(buildOutput)) {
      await this.createStubServerEntry(computeDir);
      return;
    }

    // Bundle the Astro server runtime
    await this.bundleServerRuntime(buildOutput, computeDir);

    // Copy the app's error pages so the runtime can serve them
    await this.copyErrorPages(computeDir);

    // Bundle required dependencies
    await this.bundleDependencies(computeDir);
  }

  /**
   * Copies the app's prerendered error pages into the compute bundle.
   *
   * Astro strips the page function for prerendered routes, so the runtime cannot
   * render `404.astro`/`500.astro` — the emitted HTML is the only artifact, and it
   * otherwise lives only in the static output. Copying it in is what lets the compute
   * answer with the app's own page rather than a bare `Not Found`.
   */
  private async copyErrorPages(computeDir: string): Promise<void> {
    const distPath = path.join(this.appRoot, "dist");
    for (const filename of ["404.html", "500.html"]) {
      // Under `buildOutput: "server"` prerendered HTML lands in dist/client/;
      // a plain static build leaves it at the dist root.
      const candidates = [
        path.join(distPath, "client", filename),
        path.join(distPath, filename),
      ];
      for (const candidate of candidates) {
        if (await fs.pathExists(candidate)) {
          await fs.copy(candidate, path.join(computeDir, filename));
          break;
        }
      }
    }
  }

  /**
   * Bundles the Astro server runtime using dependency tracing (nft-style).
   *
   * Astro's standalone build emits server/entry.mjs with top-level ESM
   * imports of npm packages (piccolore, send, unstorage, cookie, etc.).
   *
   * We trace the import graph from entry.mjs via esbuild's metafile to
   * discover which files inside dist/server/ are actually used, then
   * copy those into computeDir/server/. Astro's own code stays untouched
   * — we don't re-process or rebundle its output.
   *
   * Node_modules dependencies are NOT handled here — bundleDependencies()
   * runs afterward and copies npm packages into computeDir/node_modules/
   * by scanning the copied server files for bare specifier imports.
   */
  private async bundleServerRuntime(
    buildOutput: AstroBuildOutput,
    computeDir: string,
  ): Promise<void> {
    const distPath = path.join(this.appRoot, "dist");
    const serverDir = path.join(distPath, "server");

    if (!(await fs.pathExists(serverDir))) {
      throw new Error(
        `Astro server runtime not found in build output: ${serverDir}`,
      );
    }

    const entryFile = path.join(serverDir, "entry.mjs");
    if (!(await fs.pathExists(entryFile))) {
      // Fallback: copy entire server directory if entry.mjs doesn't exist
      const targetServerDir = path.join(computeDir, "server");
      try {
        await fs.copy(serverDir, targetServerDir);
      } catch (error) {
        throw new Error(
          `Failed to bundle server runtime from ${serverDir} to ${targetServerDir}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }

    const targetServerDir = path.join(computeDir, "server");
    await fs.ensureDir(targetServerDir);

    // Trace the import graph from entry.mjs. We don't actually write
    // a bundle — just use esbuild's metafile to discover every file
    // inside dist/server/ that entry.mjs (transitively) loads, so we
    // can copy just those server files instead of the whole server
    // directory. Node_modules deps are handled by bundleDependencies(),
    // so we mark packages as external here to skip tracing into them.
    let tracedInputs: string[] = [];
    try {
      const metaResult = await esbuildBuild({
        entryPoints: [entryFile],
        bundle: true,
        write: false,
        metafile: true,
        platform: "node",
        target: "node20",
        format: "esm",
        outdir: targetServerDir,
        packages: "external",
        logLevel: "silent",
      });
      if (metaResult.metafile) {
        tracedInputs = Object.keys(metaResult.metafile.inputs);
      }
    } catch (err) {
      console.warn(
        `[astro] esbuild dependency tracing failed, falling back to full server copy: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      await fs.copy(serverDir, targetServerDir);
      return;
    }

    // Always include entry.mjs and the chunks/ and pages/ directories —
    // Astro loads pages via () => import('./pages/...') dynamic imports
    // that static tracing won't catch. When config.cache.provider.entrypoint
    // is set, Astro bundles the Amplify cache provider module into this SSR
    // output (inlined into entry.mjs or emitted as a chunk under chunks/),
    // so it is packaged into compute/<name>/ by these copies with no
    // provider-specific handling required here.
    await fs.copy(entryFile, path.join(targetServerDir, "entry.mjs"));

    const chunksDir = path.join(serverDir, "chunks");
    if (await fs.pathExists(chunksDir)) {
      await fs.copy(chunksDir, path.join(targetServerDir, "chunks"));
    }

    const pagesDir = path.join(serverDir, "pages");
    if (await fs.pathExists(pagesDir)) {
      await fs.copy(pagesDir, path.join(targetServerDir, "pages"));
    }

    const middlewareFile = path.join(serverDir, "middleware.mjs");
    if (await fs.pathExists(middlewareFile)) {
      await fs.copy(
        middlewareFile,
        path.join(targetServerDir, "middleware.mjs"),
      );
    }

    // Copy strategy for server files: trace-discovered files inside
    // dist/server/ are copied file-by-file, preserving path under
    // targetServerDir. (chunks/, pages/, middleware.mjs are also
    // bulk-copied above to catch dynamic imports that tracing misses.)
    //
    // Note: node_modules copying is handled separately by
    // bundleDependencies(), which scans the copied server files for
    // bare specifier imports and copies matching packages into
    // computeDir/node_modules/. Node's module resolution walks up from
    // server/entry.mjs and finds them there.
    for (const inputPath of tracedInputs) {
      const absPath = path.resolve(inputPath);

      if (!absPath.startsWith(serverDir)) continue;

      const dest = path.join(
        targetServerDir,
        path.relative(serverDir, absPath),
      );
      if (!(await fs.pathExists(dest))) {
        await fs.ensureDir(path.dirname(dest));
        try {
          await fs.copy(absPath, dest);
        } catch (err) {
          console.warn(
            `[astro] Could not copy traced server file ${path.relative(serverDir, absPath)}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    // Copy the server package.json if present.
    const serverPkg = path.join(serverDir, "package.json");
    if (await fs.pathExists(serverPkg)) {
      await fs.copy(serverPkg, path.join(targetServerDir, "package.json"));
    }
  }

  /**
   * Creates the compute entrypoint (index.js) by bundling the proxy-entrypoint
   * source via @aws-amplifygen3/nodejs-server-runtime's bundleProxyEntrypoint.
   */
  private async createEntrypoint(computeDir: string): Promise<void> {
    await bundleProxyEntrypoint({
      callerDir: __dirname,
      outfile: path.join(computeDir, "index.js"),
      searchPaths: [
        path.join("runtime"),
        path.join("..", "src", "runtime"),
        path.join("..", "runtime"),
        path.join("..", "bundle", "runtime"),
        path.join("..", "..", "src", "runtime"),
      ],
    });
  }

  /**
   * Creates a stub server/entry.mjs file for static builds.
   * This prevents module not found errors when index.js tries to import it.
   */
  private async createStubServerEntry(computeDir: string): Promise<void> {
    const serverDir = path.join(computeDir, "server");
    await fs.ensureDir(serverDir);

    const stubContent = `// Stub server entry for static builds
// This file exists to prevent module not found errors
export const handler = async (request) => {
  return new Response('Static build - no server-side rendering available', {
    status: 404,
    headers: { 'Content-Type': 'text/plain' }
  });
};
`;

    const entryPath = path.join(serverDir, "entry.mjs");
    try {
      await fs.writeFile(entryPath, stubContent, "utf-8");
    } catch (error) {
      throw new Error(
        `Failed to create stub server entry at ${entryPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Bundles required node_modules dependencies for the Lambda function.
   * This includes Astro runtime dependencies and any user dependencies.
   */
  private async bundleDependencies(computeDir: string): Promise<void> {
    const distPath = path.join(this.appRoot, "dist");
    const packageJsonPath = path.join(distPath, "package.json");

    if (await fs.pathExists(packageJsonPath)) {
      const targetPackageJsonPath = path.join(computeDir, "package.json");
      try {
        await fs.copy(packageJsonPath, targetPackageJsonPath);
      } catch (error) {
        throw new Error(
          `Failed to bundle dependencies (package.json copy failed) from ${packageJsonPath} to ${targetPackageJsonPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Scan server chunks for external (bare specifier) imports and copy
    // the required packages from the project's node_modules into
    // compute/default/node_modules/ so they resolve at runtime.
    const serverDir = path.join(computeDir, "server");
    if (!(await fs.pathExists(serverDir))) return;

    const externalPackages = await this.detectExternalImports(serverDir);
    if (externalPackages.size === 0) return;

    const targetNodeModules = path.join(computeDir, "node_modules");
    await fs.ensureDir(targetNodeModules);

    // Trace the server output's real runtime closure first. The server build
    // imports only a few small packages at runtime; copying each one's
    // DECLARED dependency tree instead ships the build tooling that Astro's own
    // manifest declares (vite, rolldown, shiki, esbuild: over 190 MB for a
    // two-page app, past the compute size limit on some hosts). A package the
    // trace reached is copied file by file from what the trace found; a
    // package it did not reach (a dynamic import with a computed specifier,
    // a driver loaded by name) falls back to the declared-tree copy below.
    const traced = await this.traceServerClosure(
      path.join(this.appRoot, "dist", "server"),
    );
    for (const [pkg, files] of traced) {
      await this.copyTracedPackage(pkg, files, targetNodeModules);
    }

    // A package the trace did not reach, or that the trace could not run for
    // at all, is copied with its declared tree when the server output names
    // it: the server's imports are mostly the framework's own transitive
    // dependencies, which the app does not declare, so what the server names
    // is the only signal. The scan is textual (comments stripped), so a name
    // quoted in a string can still match; the cost is an extra package, where
    // a miss would be a package absent at init. Build-time packages are never
    // copied: Vite compiles the framework's runtime into the server chunks
    // (`astro:*` are virtual modules), this adapter runs only at build, and
    // the declared tree of either is the build toolchain.
    const isBuildTime = (pkg: string) =>
      pkg === "astro" || pkg.startsWith("@aws-amplifygen3/");
    for (const pkg of externalPackages) {
      if (traced.has(pkg) || isBuildTime(pkg)) continue;
      await this.copyPackageWithDeps(pkg, targetNodeModules, false);
    }

    // Second pass: scan the copied node_modules for imports that weren't
    // declared in package.json (dynamic requires, sloppy packaging, etc.)
    await this.resolveUndeclaredDeps(targetNodeModules);

    // Reported only now, against what was actually bundled: under pnpm a package
    // that one declarer cannot resolve can still arrive through another declarer's
    // directory, and that package is neither missing nor skipped.
    const stillMissing = async (pkg: string) =>
      !(await fs.pathExists(path.join(targetNodeModules, pkg)));

    for (const pkg of this.missingRequired) {
      if (await stillMissing(pkg)) {
        console.warn(`[astro] Could not resolve package "${pkg}" — skipping`);
      }
    }

    // One line for everything optional that was not installed — platform binaries
    // for other OSes, optional peers, drivers the app does not use. Each used to be
    // a warning of its own (273 for an app using unstorage and @supabase/server),
    // burying the missing REQUIRED packages, which still warn individually above.
    let skipped = 0;
    for (const pkg of this.missingOptional) {
      if (!this.missingRequired.has(pkg) && (await stillMissing(pkg)))
        skipped++;
    }
    if (skipped > 0) {
      console.log(
        `[astro] Skipped ${skipped} optional package(s) that are not installed ` +
          "(platform-specific binaries, optional peers); this is expected.",
      );
    }
  }

  /**
   * Files under node_modules that the server output reaches at runtime,
   * grouped by package, from a file trace rooted at every module in
   * `serverDir` (absolute paths). Returns an empty map when the trace cannot run, so the caller
   * falls back to the declared-tree copy for everything.
   */
  private async traceServerClosure(
    serverDir: string,
  ): Promise<Map<string, Set<string>>> {
    const byPackage = new Map<string, Set<string>>();
    if (!(await fs.pathExists(serverDir))) return byPackage;
    const roots = await this.collectJSFiles(serverDir);
    if (roots.length === 0) return byPackage;

    let fileList: Set<string>;
    try {
      // Absolute paths against the filesystem root: the app's node_modules may
      // sit above the app directory (a workspace), and the output directory
      // may sit outside it.
      const result = await nodeFileTrace(roots, {
        base: path.parse(this.appRoot).root,
        processCwd: this.appRoot,
      });
      fileList = new Set(
        [...result.fileList].map((f) =>
          path.join(path.parse(this.appRoot).root, f),
        ),
      );
      // A bare import the trace could not resolve from the server output is a
      // package that will be missing at init. Relative paths and other
      // platforms' bindings (reached from inside a package, not the server)
      // are the trace's own noise and not reported.
      for (const warning of result.warnings) {
        const m = /Failed to resolve dependency "([^"]+)"/.exec(
          warning.message,
        );
        const specifier = m?.[1];
        if (
          !specifier ||
          specifier.startsWith(".") ||
          specifier.startsWith("/")
        )
          continue;
        const pkg = packageNameFromSpecifier(specifier);
        if (!pkg || builtinModules.includes(pkg)) continue;
        if (!toPosix(warning.message).includes("/node_modules/")) {
          this.missingRequired.add(pkg);
        }
      }
    } catch (err) {
      console.warn(
        `[astro] Dependency trace failed; copying declared dependency trees instead: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return byPackage;
    }

    for (const file of fileList) {
      const pkg = packageNameFromPath(file);
      if (!pkg) continue;
      let files = byPackage.get(pkg);
      if (!files) byPackage.set(pkg, (files = new Set()));
      files.add(file);
    }
    return byPackage;
  }

  /**
   * Copies the traced files of one package into the target node_modules, at
   * the same `node_modules/<pkg>/...` path they were found at, plus the
   * package's `package.json` so `exports` and `main` resolve. A traced file is
   * a real path (symlinks resolved), so a pnpm store layout copies correctly.
   */
  private async copyTracedPackage(
    pkg: string,
    files: Set<string>,
    targetNodeModules: string,
  ): Promise<void> {
    // The package directories the trace reached, derived from the traced paths
    // themselves: resolving the name from the app root could name a different
    // copy (a hoisted version when a nested one was reached, or nothing under
    // a pnpm store), and the manifest and binaries must come from the same
    // directory as the code.
    const marker = `node_modules/${pkg}/`;
    const roots = new Set<string>();
    for (const src of files) {
      const posix = toPosix(src);
      const idx = posix.lastIndexOf(marker);
      if (idx < 0) continue;
      roots.add(src.slice(0, idx + marker.length - 1));
      const inside = posix.slice(idx + marker.length);
      const dest = path.join(targetNodeModules, pkg, ...inside.split("/"));
      await fs.ensureDir(path.dirname(dest));
      await fs.copy(src, dest, { dereference: true, overwrite: false });
    }
    const manifestDest = path.join(targetNodeModules, pkg, "package.json");
    for (const root of roots) {
      const manifestSrc = path.join(root, "package.json");
      if (
        !(await fs.pathExists(manifestDest)) &&
        (await fs.pathExists(manifestSrc))
      ) {
        await fs.copy(manifestSrc, manifestDest, { dereference: true });
      }
      // Binaries a reached package loads through a computed path, which the
      // trace cannot follow: sharp's wasm fallback opens its .wasm by a name
      // it builds from the version at runtime. Never build tooling, so copying
      // every such file of a reached package is cheap and complete.
      for (const file of await collectFiles(root, NATIVE_ASSET)) {
        const dest = path.join(
          targetNodeModules,
          pkg,
          path.relative(root, file),
        );
        if (await fs.pathExists(dest)) continue;
        await fs.ensureDir(path.dirname(dest));
        await fs.copy(file, dest, { dereference: true });
      }
    }
  }

  /** Required packages a declarer could not resolve; warned about at the end. */
  private missingRequired = new Set<string>();

  /** Optional packages a declarer could not resolve; summarized at the end. */
  private missingOptional = new Set<string>();

  /**
   * Copies a package and its transitive production, optional, and peer
   * dependencies into the target node_modules directory.
   * Skips packages already copied.
   *
   * `optional` is what the DECLARING package says about this one: an
   * `optionalDependencies` entry, or a peer marked `optional` in
   * `peerDependenciesMeta`. Those are routinely absent — `fsevents` off macOS, every
   * other platform's native binding, storage drivers the app never configured — so a
   * missing one is skipped quietly. A missing required package still warns: that
   * one can fail the deployed app at init.
   *
   * `fromDir` is the declaring package's real directory. A dependency is resolved
   * from there first, as Node does at runtime: pnpm keeps a package's dependencies
   * beside it under `.pnpm/`, not in the app's `node_modules`, so resolving only from
   * the app root reported them missing and dropped them.
   */
  private async copyPackageWithDeps(
    pkg: string,
    targetNodeModules: string,
    optional: boolean,
    fromDir?: string,
  ): Promise<void> {
    const dest = path.join(targetNodeModules, pkg);
    if (await fs.pathExists(dest)) return;

    const resolved = this.resolvePackagePath(pkg, fromDir);
    if (!resolved) {
      (optional ? this.missingOptional : this.missingRequired).add(pkg);
      return;
    }

    await fs.ensureDir(path.dirname(dest));
    await fs.copy(resolved, dest, { dereference: true });

    const pkgJsonPath = path.join(resolved, "package.json");
    if (!(await fs.pathExists(pkgJsonPath))) return;

    let pkgJson;
    try {
      pkgJson = await fs.readJSON(pkgJsonPath);
    } catch (err) {
      console.warn(
        `[astro] Could not read ${pkgJsonPath}, skipping its transitive dependencies: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }

    const optionalDeps = new Set(
      Object.keys(pkgJson.optionalDependencies ?? {}),
    );
    const peerMeta: Record<string, { optional?: boolean } | undefined> =
      pkgJson.peerDependenciesMeta ?? {};
    const deps = new Map<string, boolean>();
    for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
      // npm lists an optional dependency under `dependencies` too; optional wins.
      deps.set(dep, optionalDeps.has(dep));
    }
    for (const dep of optionalDeps) deps.set(dep, true);
    for (const dep of Object.keys(pkgJson.peerDependencies ?? {})) {
      if (!deps.has(dep)) deps.set(dep, peerMeta[dep]?.optional === true);
    }

    const declaringDir = realpathOrSelf(resolved);
    for (const [dep, depOptional] of deps) {
      await this.copyPackageWithDeps(
        dep,
        targetNodeModules,
        depOptional,
        declaringDir,
      );
    }
  }

  /**
   * Scans all JS files inside the copied node_modules for bare specifier
   * imports that weren't captured by package.json dependency declarations.
   * Copies any missing packages it finds.
   */
  private async resolveUndeclaredDeps(
    targetNodeModules: string,
    attempted: Set<string> = new Set(),
  ): Promise<void> {
    const scannedImports = await this.detectExternalImports(targetNodeModules);
    const newPackages: string[] = [];

    for (const pkg of scannedImports) {
      if (attempted.has(pkg)) continue;
      const dest = path.join(targetNodeModules, pkg);
      if (!(await fs.pathExists(dest))) {
        newPackages.push(pkg);
      }
    }

    if (newPackages.length === 0) return;

    // Optional: no manifest declares these, so nothing installed them — a miss is a
    // dynamic import of a driver the app does not use, or text the scan mistook for
    // an import (`A`, `foo`, `some-module` in a real build). Neither can be a
    // dependency the app works with locally.
    for (const pkg of newPackages) {
      attempted.add(pkg);
      await this.copyPackageWithDeps(pkg, targetNodeModules, true);
    }

    await this.resolveUndeclaredDeps(targetNodeModules, attempted);
  }

  /**
   * Scans all .mjs/.js/.cjs files in a directory tree for bare specifier
   * imports (e.g. `from "cookie"`, `import("sharp")`, `require("send")`)
   * that require node_modules. Skips Node.js builtins (node:*).
   */
  private async detectExternalImports(dir: string): Promise<Set<string>> {
    const packages = new Set<string>();
    const builtins = new Set(builtinModules);
    const files = await this.collectJSFiles(dir);

    for (const file of files) {
      // Comments are dropped first: Astro's error text quotes
      // `from "astro/config"` in a JSDoc block, which is not an import.
      const content = stripComments(await fs.readFile(file, "utf-8"));

      // Match ESM: from "pkg", import("pkg")
      // Match CJS: require("pkg")
      // Use \s* (not \s+) for `from` to handle minified output like: from"pkg"
      const importRegex =
        /(?:from\s*|import\(\s*|require\(\s*)['"]((?!\.\/|\.\.\/|node:)[^'"]+)['"]/g;
      // Match side-effect imports: import "pkg" or import 'pkg'
      const sideEffectRegex =
        /(?:^|;|\n)\s*import\s*['"]((?!\.\/|\.\.\/|node:)[^'"]+)['"]/g;
      let match;
      while ((match = importRegex.exec(content)) !== null) {
        const specifier = match[1];
        const parts = specifier.split("/");
        const pkgName = specifier.startsWith("@")
          ? `${parts[0]}/${parts[1]}`
          : parts[0];
        if (!builtins.has(pkgName) && isPackageName(pkgName)) {
          packages.add(pkgName);
        }
      }
      while ((match = sideEffectRegex.exec(content)) !== null) {
        const specifier = match[1];
        const parts = specifier.split("/");
        const pkgName = specifier.startsWith("@")
          ? `${parts[0]}/${parts[1]}`
          : parts[0];
        if (!builtins.has(pkgName) && isPackageName(pkgName)) {
          packages.add(pkgName);
        }
      }
    }

    return packages;
  }

  private async collectJSFiles(dir: string): Promise<string[]> {
    const results: string[] = [];
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...(await this.collectJSFiles(full)));
      } else if (
        entry.name.endsWith(".mjs") ||
        entry.name.endsWith(".js") ||
        entry.name.endsWith(".cjs")
      ) {
        results.push(full);
      }
    }
    return results;
  }

  /**
   * Resolves a package name to its directory on disk, from `fromDir` when given
   * and then from the app root. Returns undefined if not found.
   */
  private resolvePackagePath(
    pkg: string,
    fromDir?: string,
  ): string | undefined {
    // The declaring package's own directory first (see copyPackageWithDeps), then
    // the app root, which covers server-code imports and hoisted installs.
    if (fromDir !== undefined) {
      const fromDeclarer = resolvePackageFrom(fromDir, pkg);
      if (fromDeclarer !== undefined) return fromDeclarer;
    }
    return resolvePackageFrom(this.appRoot, pkg);
  }
}

/** The real path of `dir`, or `dir` itself when it cannot be resolved. */
/**
 * The package a `node_modules/...` path belongs to: the LAST `node_modules`
 * segment decides, so a nested or pnpm-store path names the inner package.
 * `null` for a path outside node_modules.
 */
function packageNameFromPath(rel: string): string | null {
  const parts = toPosix(rel).split("/");
  const idx = parts.lastIndexOf("node_modules");
  if (idx < 0 || idx + 1 >= parts.length) return null;
  const first = parts[idx + 1];
  if (first.startsWith("@")) {
    return idx + 2 < parts.length ? `${first}/${parts[idx + 2]}` : null;
  }
  return first;
}

/**
 * Removes block and full-line comments from source text. Approximate on
 * purpose (a `/*` inside a string would also match): the result feeds a
 * textual import scan whose misses are backed by the file trace, and whose
 * false positives are what this guards against.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** `p` with the platform separator replaced by `/`, so segment matching is the same on every OS. */
function toPosix(p: string): string {
  return path.sep === "/" ? p : p.split(path.sep).join("/");
}

/** Native and WebAssembly artifacts a package loads by a computed path. */
const NATIVE_ASSET = /\.(wasm|node|so(\.\d+)*|dylib|dll)$/;

/** Files under `dir` (recursively, skipping nested node_modules) matching `pattern`. */
async function collectFiles(dir: string, pattern: RegExp): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectFiles(full, pattern)));
    else if (pattern.test(entry.name)) out.push(full);
  }
  return out;
}

/** The package name of a bare import specifier (`@scope/name/sub` → `@scope/name`). */
function packageNameFromSpecifier(specifier: string): string | null {
  const parts = specifier.replace(/^node:/, "").split("/");
  if (parts[0].startsWith("@"))
    return parts.length > 1 ? `${parts[0]}/${parts[1]}` : null;
  return parts[0] || null;
}

function realpathOrSelf(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/** Resolves `pkg`'s directory the way a module in `baseDir` would find it. */
function resolvePackageFrom(baseDir: string, pkg: string): string | undefined {
  const req = createRequire(path.join(baseDir, "package.json"));
  try {
    const pkgJsonPath = req.resolve(`${pkg}/package.json`);
    return path.dirname(pkgJsonPath);
  } catch {
    // package.json may not be exported — resolve main entry and walk up
    try {
      const mainPath = req.resolve(pkg);
      let dir = path.dirname(mainPath);
      while (dir !== path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, "package.json"))) {
          const pkgJson = fs.readJsonSync(path.join(dir, "package.json"));
          if (pkgJson.name === pkg) return dir;
        }
        dir = path.dirname(dir);
      }
    } catch {
      // Main entry not resolvable — fall back to a node_modules lookup. This
      // handles a package with only subpath exports and no main/default
      // export, where BOTH `require.resolve` calls above throw
      // ERR_PACKAGE_PATH_NOT_EXPORTED: `@astrojs/internal-helpers` exports
      // only ./path, ./remote and ./fs, and is imported at runtime by Astro's
      // own server chunks.
      return findInNodeModules(baseDir, pkg);
    }
    return undefined;
  }
}

/**
 * Locates a package by walking `node_modules` from `appRoot` upward, the way
 * Node's own resolver does.
 *
 * Checking only `<appRoot>/node_modules` is wrong for any install that hoists:
 * in a workspace the dependency sits in the ROOT `node_modules`, not the app's,
 * so the package was reported as unresolvable and silently dropped from the
 * bundle. The app then deployed green and died at init with `Cannot find
 * package` — the failure this walk exists to prevent.
 */
function findInNodeModules(appRoot: string, pkg: string): string | undefined {
  let dir = path.resolve(appRoot);
  for (;;) {
    const candidate = path.join(dir, "node_modules", pkg);
    const manifest = path.join(candidate, "package.json");
    if (fs.existsSync(manifest)) {
      try {
        if (fs.readJsonSync(manifest).name === pkg) return candidate;
      } catch {
        // An unreadable manifest is not this package; keep walking.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Warns when middleware resolves paths against its own module URL.
 *
 * Bundling moves that URL: `new URL("./policy.json", import.meta.url)` resolves next to
 * the generated handler rather than next to Astro's chunk. Worth saying out loud — but
 * NOT a regression this bundling introduces, and measured before assuming otherwise:
 * Vite leaves such a URL literal and emits no asset for it, so `dist/` never contains
 * the file in the first place and the same read already fails in classic mode, where
 * middleware runs from `dist/server/chunks/`.
 *
 * The fix for an app is the same in both modes — import the data so the bundler can
 * see it — which is what this points at.
 */
function warnAboutModuleRelativePaths(middlewareEntry: string): void {
  let source: string;
  try {
    source = fs.readFileSync(middlewareEntry, "utf-8");
  } catch {
    return;
  }
  if (!source.includes("import.meta.url")) return;

  console.warn(
    "[astro] middleware resolves a path against `import.meta.url`. Bundled into its " +
      "own compute, that resolves beside the generated handler, and Astro emits no " +
      "asset for such a URL in any mode — import the file instead (e.g. " +
      '`import policy from "./policy.json"`) so it travels with the code.',
  );
}

/** What the render compute's middleware module becomes in edge mode. */
export const PASSTHROUGH_MIDDLEWARE_SOURCE =
  "export const onRequest = (_context, next) => next();\n";

/**
 * Replaces the render compute's copy of the middleware module with a pass-through.
 *
 * Astro does NOT take middleware out of the server bundle in edge mode, whatever the
 * adapter declares: it reports the module through `astro:build:ssr` and still wires it
 * into the server manifest (`middleware: () => import("./virtual_astro_middleware.mjs")`),
 * and nothing in its runtime reads `middlewareMode` to skip it. Measured on Astro 6.4.8
 * and 7.4.4: a request to the render compute alone ran the app's middleware. Behind the
 * middleware compute that is a second run per request — headers set twice, `Set-Cookie`
 * duplicated, side effects repeated.
 *
 * `middlewareEntry` is that same module, so its path under `dist/server/` is where the
 * manifest imports it from in the render compute. Overwritten there only: the
 * middleware compute is bundled from `dist/`, which stays untouched. Locals already
 * reach the render through the signed header, so the render needs nothing from it.
 *
 * Throws when the module sits outside `dist/server/`: there is then no known copy to
 * neutralize, and deploying would run middleware twice without a word.
 */
export async function stripServerMiddleware(
  middlewareEntry: string,
  serverDistDir: string,
  computeDir: string,
): Promise<string> {
  const relative = path.relative(serverDistDir, middlewareEntry);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `Astro reported a middleware entry point outside ${serverDistDir}: ${middlewareEntry}. ` +
        "Refusing to deploy, because the render compute would still run middleware " +
        "on every request the middleware compute already handled.",
    );
  }
  const target = path.join(computeDir, "server", relative);
  await fs.ensureDir(path.dirname(target));
  await fs.writeFile(target, PASSTHROUGH_MIDDLEWARE_SOURCE, "utf-8");
  return target;
}

/**
 * Bundles the app's Astro middleware into its own compute function.
 *
 * `middlewareEntry` is the module Astro emits for the adapter when
 * `adapterFeatures.edgeMiddleware` is set — the app's `onRequest`, with Astro's
 * `sequence()` already applied. Astro leaves a copy in the SSR bundle too;
 * stripServerMiddleware() neutralizes it, so this compute is the only place it runs.
 *
 * Steps:
 * 1. Bundle createHandler(createAstroMiddlewareFn(onRequest)) → handler.mjs
 * 2. Bundle middleware-http-server.ts → http-server.mjs
 * 3. Generate server.mjs wiring handler onto the HTTP server shim
 * 4. Bundle middleware-proxy-entrypoint.ts → index.js via bundleProxyEntrypoint()
 *
 * Throws rather than returning false when the entry cannot be bundled: the render's
 * copy is stubbed out afterwards, so a soft failure here would deploy
 * an app whose middleware silently never runs — an auth check that no longer runs
 * is worse than a build that fails.
 */
export async function bundleMiddleware(
  middlewareEntry: string,
  amplifyOutputDir: string,
  site: Record<string, unknown> = {},
): Promise<boolean> {
  if (!fs.existsSync(middlewareEntry)) {
    throw new Error(
      `Astro reported a middleware entry point that does not exist: ${middlewareEntry}. ` +
        "Refusing to deploy, because middleware has been removed from the server " +
        "bundle and would silently never run.",
    );
  }

  const middlewareDest = path.join(
    amplifyOutputDir,
    "compute",
    MIDDLEWARE_COMPUTE_NAME,
  );
  fs.mkdirSync(middlewareDest, { recursive: true });

  warnAboutModuleRelativePaths(middlewareEntry);

  // 1. Bundle createHandler(createAstroMiddlewareFn(onRequest)) → handler.mjs
  //
  // The middleware module is NOT external here: Astro's chunk imports sibling
  // chunks (`./chunks/*.mjs`) and npm packages, and inlining the graph keeps this
  // compute free of a node_modules tree to copy and cold-start.
  const adapterSourcePath = resolveRuntimeFile(
    __dirname,
    "middleware-adapter.ts",
  );
  const astroRunnerPath = resolveRuntimeFile(__dirname, "astro-middleware.ts");
  const handlerEntrypointCode = [
    `import { onRequest } from "${middlewareEntry.replace(/\\/g, "/")}";`,
    `import { createHandler } from "${adapterSourcePath.replace(/\\/g, "/")}";`,
    `import { createAstroMiddlewareFn } from "${astroRunnerPath.replace(/\\/g, "/")}";`,
    // The app's i18n locales, trailing slash and build format: `createContext()` and
    // `sequence()` need them and cannot derive them from a request.
    `export default createHandler(createAstroMiddlewareFn(onRequest, ${JSON.stringify(site)}));`,
  ].join("\n");
  const handlerEntrypointPath = path.join(middlewareDest, "_handler_entry.mjs");
  fs.writeFileSync(handlerEntrypointPath, handlerEntrypointCode);

  await esbuildBuild({
    entryPoints: [handlerEntrypointPath],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    outfile: path.join(middlewareDest, "handler.mjs"),
  });
  fs.unlinkSync(handlerEntrypointPath);

  // 2. Bundle the HTTP shim → http-server.mjs
  const httpServerSourcePath = resolveRuntimeFile(
    __dirname,
    "middleware-http-server.ts",
  );
  await esbuildBuild({
    entryPoints: [httpServerSourcePath],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    outfile: path.join(middlewareDest, "http-server.mjs"),
  });

  // 3. Generate server.mjs — wires handler onto the pre-bound server
  const serverCode = [
    `const { default: handler } = await import("./handler.mjs");`,
    `const { createMiddlewareHttpServer } = await import("./http-server.mjs");`,
    ``,
    `const shimServer = createMiddlewareHttpServer(handler, {`,
    `  healthPath: ${JSON.stringify(MIDDLEWARE_HEALTH_PATH)},`,
    `});`,
    ``,
    `// Swap the early placeholder with the real middleware shim.`,
    `globalThis.__middlewareHandler = (req, res) => shimServer.emit("request", req, res);`,
    ``,
  ].join("\n");
  fs.writeFileSync(path.join(middlewareDest, "server.mjs"), serverCode);

  // 4. Bundle proxy entrypoint → index.js (Lambda handler)
  //    Port is bound synchronously in the banner (CJS) before ESM evaluation.
  const earlyBindBanner = [
    `var __amplifyHttp = require("http");`,
    `var __amplifyAsyncHooks = require("async_hooks");`,
    `if (!globalThis.__openNextAls) globalThis.__openNextAls = new __amplifyAsyncHooks.AsyncLocalStorage();`,
    `var __earlyServer = __amplifyHttp.createServer(function(req, res) {`,
    `  var p = (req.url || "/").split("?")[0];`,
    `  if (p === ${JSON.stringify(MIDDLEWARE_HEALTH_PATH)}) {`,
    `    res.writeHead(200, {"content-type":"text/plain"});`,
    `    res.end("ok");`,
    `    return;`,
    `  }`,
    `  if (globalThis.__middlewareHandler) {`,
    `    globalThis.__middlewareHandler(req, res);`,
    `  } else {`,
    `    res.writeHead(503);`,
    `    res.end("middleware not ready");`,
    `  }`,
    `});`,
    `var __ep = process.env.AWS_LAMBDA_HTTP_ENDPOINT || "localhost:3000";`,
    `var __ci = __ep.lastIndexOf(":");`,
    `var __host = __ci > 0 ? __ep.slice(0, __ci) : "localhost";`,
    `var __port = __ci > 0 ? Number(__ep.slice(__ci + 1)) : 3000;`,
    `if (!Number.isInteger(__port) || __port < 1) {`,
    `  throw new Error("[middleware] invalid port in AWS_LAMBDA_HTTP_ENDPOINT: " + __ep);`,
    `}`,
    `__earlyServer.on("error", function(e) {`,
    `  console.error("[middleware] early-bind server failed on " + __host + ":" + __port + ":", e.message);`,
    `  process.exit(1);`,
    `});`,
    `__earlyServer.listen(__port, __host);`,
    `globalThis.__middlewareServer = __earlyServer;`,
  ].join("\n");

  await bundleProxyEntrypoint({
    callerDir: __dirname,
    outfile: path.join(middlewareDest, "index.js"),
    entrypointFilename: "middleware-proxy-entrypoint.ts",
    searchPaths: [
      path.join("runtime"),
      path.join("..", "src", "runtime"),
      path.join("..", "runtime"),
      path.join("..", "bundle", "runtime"),
      path.join("..", "..", "src", "runtime"),
    ],
    external: ["./server.mjs"],
    define: {
      __MIDDLEWARE_HEALTH_PATH__: JSON.stringify(MIDDLEWARE_HEALTH_PATH),
    },
    extraBannerJs: earlyBindBanner,
  });

  return true;
}

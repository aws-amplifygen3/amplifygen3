import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const DEFAULT_ENTRYPOINT_FILENAME = "proxy-entrypoint.ts";

/** Searches candidate paths for the entrypoint .ts file (consumed by esbuild, not tsc). */
function resolveProxyEntrypointPath(
  callerDir: string,
  searchPaths: string[],
  entrypointFilename: string,
): string {
  const candidates = searchPaths.map((rel) =>
    path.join(callerDir, rel, entrypointFilename),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Compute bundling failed: runtime proxy entrypoint not found. ` +
      `Searched: ${candidates.join(", ")}. ` +
      `Ensure the source tree (${entrypointFilename}) is present alongside the compiled output.`,
  );
}

export interface BundleProxyOptions {
  /**
   * Pin the compute root to ESM by writing `"type": "module"` into the
   * `package.json` beside the entrypoint. Only for a root whose `.js` files are
   * all ESM: a CommonJS sibling (OpenNext's `server.js`) would stop loading.
   */
  esmPackageJson?: boolean;
  /** __dirname of the calling adapter module. */
  callerDir: string;
  /** Output path for the main bundled file (e.g. ".amplify/compute/default/index.js"). */
  outfile: string;
  /** Directories (relative to callerDir) to search for the entrypoint. */
  searchPaths?: string[];
  /** Entrypoint filename. Defaults to "proxy-entrypoint.ts". */
  entrypointFilename?: string;
  /** Modules to mark as external in the esbuild bundle. */
  external?: string[];
  /** Compile-time constants injected via esbuild `define`. */
  define?: Record<string, string>;
  /** Extra JS to prepend in the esbuild banner (runs before ESM evaluation). */
  extraBannerJs?: string;
}

/**
 * Bundles the proxy entrypoint into an ESM file plus code-split chunks.
 *
 * Uses esbuild's `splitting: true` so that dynamic `import()` calls in the
 * entrypoint produce separate chunk files rather than inlining their module
 * graph into the main bundle. This is critical for cold-start race timing:
 * the hosting runtime probes the public port aggressively, and any
 * top-level static import in the bundled entrypoint (notably `node:http`
 * via the lifecycle's health-check module) forces Node to parse that graph
 * before the entrypoint's own code begins. Splitting keeps the main bundle
 * minimal so the framework's `listen()` fires inside the initial `await
 * loadServerEntry(...)` as early as possible.
 *
 * The caller specifies `outfile` as if producing a single file; this
 * function derives `outdir` from it and renames the main output chunk to
 * match the requested filename. Split chunks land alongside it and are
 * loaded lazily by the ESM runtime.
 */
export async function bundleProxyEntrypoint(
  options: BundleProxyOptions,
): Promise<void> {
  const searchPaths = options.searchPaths ?? [
    path.join("runtime"),
    path.join("..", "src", "runtime"),
  ];
  const entrypointFilename =
    options.entrypointFilename ?? DEFAULT_ENTRYPOINT_FILENAME;

  const entrypoint = resolveProxyEntrypointPath(
    options.callerDir,
    searchPaths,
    entrypointFilename,
  );

  const bannerParts = [
    "import { createRequire as topLevelCreateRequire } from 'module';",
    "const require = topLevelCreateRequire(import.meta.url);",
  ];

  const outdir = path.dirname(options.outfile);
  const entrypointBasename = path.basename(
    entrypoint,
    path.extname(entrypoint),
  );

  // An `.mjs` outfile means the root is not declared ESM (a CommonJS sibling
  // forbids it), so the split chunks must say what they are too.
  const ext = path.extname(options.outfile) === ".mjs" ? ".mjs" : ".js";
  await build({
    entryPoints: [entrypoint],
    outdir,
    outExtension: { ".js": ext },
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: ["node20", "node22"],
    external: options.external,
    define: options.define,
    banner: {
      js: bannerParts.join("\n"),
    },
  });

  // esbuild names the main chunk `<source basename>.js`. Rename it to the
  // requested outfile when the name or the extension differs.
  const esbuildOutput = path.join(outdir, `${entrypointBasename}${ext}`);
  if (esbuildOutput !== options.outfile && fs.existsSync(esbuildOutput)) {
    fs.renameSync(esbuildOutput, options.outfile);
  }

  // Insert extraBannerJs into the entry file only (not split chunks).
  // esbuild's `banner` applies to all output files, but extraBannerJs
  // (e.g. early port binding) must only run once in the entry chunk.
  // Inserted after the createRequire shim so `require` is available.
  if (options.extraBannerJs) {
    const entryContent = fs.readFileSync(options.outfile, "utf-8");
    const shimMarker =
      "const require = topLevelCreateRequire(import.meta.url);";
    const shimIdx = entryContent.indexOf(shimMarker);
    if (shimIdx !== -1) {
      const insertPos = entryContent.indexOf("\n", shimIdx) + 1;
      fs.writeFileSync(
        options.outfile,
        entryContent.slice(0, insertPos) +
          options.extraBannerJs +
          "\n" +
          entryContent.slice(insertPos),
      );
    } else {
      fs.writeFileSync(
        options.outfile,
        options.extraBannerJs + "\n" + entryContent,
      );
    }
  }

  if (options.esmPackageJson) ensureEsmPackageJson(outdir);
}

/**
 * Pins a compute root to ESM. The entrypoint is `.js` with ESM syntax; without
 * `"type": "module"` beside it Node still runs it, but only after a failed
 * CommonJS parse and a MODULE_TYPELESS_PACKAGE_JSON warning on every cold start,
 * which the hosting log stream records at ERROR level. A compute may already
 * carry a copy of the app's package.json (a traced manifest); its fields are
 * kept and only `type` is set.
 */
export function ensureEsmPackageJson(computeDir: string): void {
  const file = path.join(computeDir, "package.json");
  let manifest: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      manifest = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<
        string,
        unknown
      >;
    } catch {
      manifest = {};
    }
  }
  if (manifest.type === "module") return;
  manifest.type = "module";
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
}

/**
 * Build-time configuration helpers for integrating the Amplify cache handler
 * with the Next.js (>= 16.2) `cacheHandler` configuration field.
 *
 * The Amplify cache handler is wired in entirely post-build, from
 * `adapter.onBuildComplete` via {@link bundleCacheHandler}: the bundled handler
 * is copied into the compute app's build dist directory and the inlined config
 * in the generated `server.cjs` is patched. The handler is deliberately *not*
 * injected into the build-time Next.js config (`modifyConfig`), because Next.js
 * resolves a relative `cacheHandler` value against the project directory during
 * `next build` and would fail to import the handler before it has been bundled.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPagesCacheTagInstaller } from "./runtime/pages-cache-tag.js";
import { buildOnDemandPurgeInstaller } from "./runtime/pages-on-demand-purge.js";
import { buildIsrFallbackInstaller } from "./runtime/isr-fallback.js";
import type { BuildContext } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Filename of the bundled Amplify cache handler placed in the compute app
 * directory during `onBuildComplete`.
 */
export const CACHE_HANDLER_FILENAME = "amplify-cache-handler.cjs";

/**
 * Directory, relative to the compute app directory, into which the bundled
 * cache handler is copied. This is the Next.js build dist directory.
 */
const CACHE_HANDLER_DIST_DIR = ".next";

/**
 * JavaScript expression written into the generated `server.cjs` as the value of
 * `cacheHandler` (see {@link patchInlinedConfig}). This is applied post-build
 * only; it is never placed in the build-time config.
 *
 * Rather than a relative path string (which Next.js resolves against an
 * internal, version-dependent base directory), the value is an **absolute**
 * path computed at runtime from the server entry's own `__dirname`:
 * `require("path").join(__dirname, ".next", "amplify-cache-handler.cjs")`. The
 * bundled handler is placed at `<computeAppDir>/.next/` (see
 * {@link bundleCacheHandler}) and `server.cjs` lives at `<computeAppDir>/`, so
 * this expression always resolves to the bundled handler regardless of the
 * working directory or how Next.js resolves relative handler paths. Because
 * `formatDynamicImportPath` passes absolute paths through unchanged, the same
 * bundle resolves correctly both in local emulation and on the deployment host
 * (mirroring the OpenNext adapter's `isr-cache-handler.cjs` wiring).
 */
export const CACHE_HANDLER_REQUIRE_EXPRESSION = `require("path").join(__dirname, ${JSON.stringify(
  CACHE_HANDLER_DIST_DIR,
)}, ${JSON.stringify(CACHE_HANDLER_FILENAME)})`;

/** Minimum Next.js version that supports this cache handler integration. */
const MIN_SUPPORTED_VERSION = { major: 16, minor: 2, patch: 0 };

/**
 * Returns `true` when the customer has configured a custom `cacheHandler`,
 * i.e. when `config.cacheHandler` is a non-empty string. Returns `false` for
 * `undefined`, `null`, an empty string, or any non-string value.
 */
export function hasCustomerCacheHandler(config: Record<string, any>): boolean {
  const cacheHandler = config?.cacheHandler;
  return typeof cacheHandler === "string" && cacheHandler.length > 0;
}

/**
 * Returns `true` when `nextVersion` is `>= 16.2.0`. Pre-release and build
 * metadata suffixes are ignored for the comparison (e.g. `16.2.0-canary.3` is
 * treated as `16.2.0`). Returns `false` for versions that cannot be parsed.
 */
export function isCacheHandlerSupported(nextVersion: string): boolean {
  const parsed = parseVersion(nextVersion);
  if (!parsed) {
    return false;
  }

  const { major, minor, patch } = parsed;
  const min = MIN_SUPPORTED_VERSION;

  if (major !== min.major) return major > min.major;
  if (minor !== min.minor) return minor > min.minor;
  return patch >= min.patch;
}

/**
 * Patches the inlined Next.js configuration in a generated `server.cjs` source
 * so the Amplify cache handler is used at runtime.
 *
 * The compute generator (and Next.js standalone output) declares the resolved
 * config as `const <var> = { ...JSON... };` and exposes it via
 * `process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(<var>)`. The
 * config variable name is detected from that assignment (falling back to
 * `nextConfig`) so the patch works regardless of the identifier Next.js emits.
 *
 * This function locates that JSON object literal, parses it, removes any
 * existing `cacheHandler` and sets `cacheMaxMemorySize` to `0`, then serializes
 * it back. It additionally appends a `<var>.cacheHandler = <expr>;` statement
 * immediately after the declaration, where `<expr>` is the `__dirname`-anchored
 * {@link CACHE_HANDLER_REQUIRE_EXPRESSION}. The assignment is appended (rather
 * than inlined into the JSON literal) because the handler path must be computed
 * at runtime, which cannot be expressed in JSON. Placing it right after the
 * declaration ensures both the `__NEXT_PRIVATE_STANDALONE_CONFIG` serialization
 * and the `startServer({ config })` call observe the resolved handler.
 *
 * Throws a descriptive error if the inlined config literal cannot be located or
 * fails to parse, including the offending fragment.
 */
export function patchInlinedConfig(serverCjsSource: string): string {
  const configVar = detectConfigVarName(serverCjsSource);

  const declMatch = serverCjsSource.match(
    new RegExp(`(?:const|let|var)\\s+${configVar}\\s*=\\s*`),
  );
  if (!declMatch || declMatch.index === undefined) {
    throw new Error(
      `Unable to locate the inlined \`${configVar}\` declaration in the ` +
        "generated server.cjs source. Expected a statement of the form " +
        `\`const ${configVar} = { ... };\`.`,
    );
  }

  const literalStart = declMatch.index + declMatch[0].length;
  if (serverCjsSource[literalStart] !== "{") {
    const fragment = serverCjsSource.slice(literalStart, literalStart + 80);
    throw new Error(
      `Inlined \`${configVar}\` declaration is not an object literal. ` +
        `Offending fragment: ${fragment}`,
    );
  }

  const literalEnd = findObjectLiteralEnd(serverCjsSource, literalStart);
  if (literalEnd === -1) {
    const fragment = serverCjsSource.slice(literalStart, literalStart + 80);
    throw new Error(
      `Unable to find the end of the inlined \`${configVar}\` object literal. ` +
        `Offending fragment: ${fragment}`,
    );
  }

  const literal = serverCjsSource.slice(literalStart, literalEnd);

  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(literal);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to parse the inlined \`${configVar}\` object literal: ${reason}. ` +
        `Offending fragment: ${literal}`,
    );
  }

  // cacheHandler is set via a runtime expression appended after the literal;
  // cacheMaxMemorySize stays in the literal as a JSON-safe number.
  delete parsed.cacheHandler;
  parsed.cacheMaxMemorySize = 0;

  const patchedLiteral = JSON.stringify(parsed);

  const assignment = `\n${configVar}.cacheHandler = ${CACHE_HANDLER_REQUIRE_EXPRESSION};`;

  // Insert the assignment immediately after the config literal so it runs
  // before the literal is consumed (the __NEXT_PRIVATE_STANDALONE_CONFIG
  // serialization and the startServer({ config }) call). The declaration may or
  // may not be terminated with a semicolon: the compute generator emits one,
  // but Next.js's native standalone server.js relies on ASI and omits it. Only
  // treat a semicolon on the same line (after optional spaces/tabs) as the
  // statement terminator; otherwise synthesize one so the result stays valid.
  const head = serverCjsSource.slice(0, literalStart);
  const afterLiteral = serverCjsSource.slice(literalEnd);
  const sameLineSemicolon = afterLiteral.match(/^[ \t]*;/);
  if (sameLineSemicolon) {
    const terminator = sameLineSemicolon[0];
    return (
      head +
      patchedLiteral +
      terminator +
      assignment +
      afterLiteral.slice(terminator.length)
    );
  }
  return head + patchedLiteral + ";" + assignment + afterLiteral;
}

/**
 * Appends the Pages Router cache-tag wrapper to a generated `server.cjs` source.
 *
 * The wrapper (see `runtime/pages-cache-tag.ts`) monkeypatches the HTTP response
 * prototype so Pages Router ISR/SSG responses carry `x-amplify-cache-tags`, the
 * same header the App Router emits via the Amplify cache handler. It is appended
 * to the end of the source: the patch installs on the `http.ServerResponse`
 * prototype at module load, so it takes effect for every later response
 * regardless of ordering relative to the `startServer` call.
 *
 * `basePath` is baked into the installer so the runtime page-path
 * canonicalization strips it before deriving the tag, keeping the HTML and
 * `_next/data` tags aligned under a configured `basePath`.
 */
export function installPagesCacheTagWrapper(
  serverCjsSource: string,
  basePath: string = "",
): string {
  return serverCjsSource + "\n" + buildPagesCacheTagInstaller(basePath);
}

/**
 * Appends the Pages Router on-demand purge wrapper to a generated `server.cjs`
 * source.
 *
 * The wrapper (see `runtime/pages-on-demand-purge.ts`) hooks Next's router-server
 * registry `.revalidate` entry so an on-demand `res.revalidate()` fires the
 * edge-cache purge upstream of the render (and its `ResponseCache` coalescing),
 * rather than from the cache handler's `set()`. It is appended to the end of the
 * source, after the `startServer(...)` call, so it installs once the registry
 * entry has been populated by Next's `initialize()`.
 *
 * `basePath` is baked into the installer so the runtime page-path
 * canonicalization strips it before deriving the purge tag, keeping the tag
 * aligned with the serve-side stamp under a configured `basePath`.
 */
export function installOnDemandPurgeWrapper(
  serverCjsSource: string,
  basePath: string = "",
): string {
  return serverCjsSource + "\n" + buildOnDemandPurgeInstaller(basePath);
}

/**
 * Prepends the ISR render-failure fallback wrapper (`runtime/isr-fallback.ts`)
 * to a generated `server.cjs`. It goes at the top, unlike the appended
 * wrappers above, because it must patch `http.createServer` before
 * `startServer` runs.
 */
export function installIsrFallbackWrapper(serverCjsSource: string): string {
  return buildIsrFallbackInstaller() + serverCjsSource;
}

/**
 * Determines the variable name holding the inlined Next.js config in a
 * `server.cjs` source. Next.js standalone output and the compute generator
 * expose the config via `__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(<var>)`;
 * the name is read from that assignment so the patch is not tied to a specific
 * identifier. Falls back to `nextConfig` when the assignment is absent (e.g. in
 * simplified fixtures), matching the name the compute generator emits.
 */
function detectConfigVarName(serverCjsSource: string): string {
  const match = serverCjsSource.match(
    /__NEXT_PRIVATE_STANDALONE_CONFIG\s*=\s*JSON\.stringify\(\s*(\w+)\s*\)/,
  );
  return match ? match[1] : "nextConfig";
}

// Post-build transforms applied to the generated server.cjs, in order. Each is
// a pure (string) => string closed over the build-time config it needs. Append
// future transforms here.
function serverCjsTransforms(basePath: string): Array<(src: string) => string> {
  return [
    patchInlinedConfig, // wire the Amplify cache handler into the inlined config
    (src) => installPagesCacheTagWrapper(src, basePath), // stamp Pages Router purge tags on ISR/SSG responses
    (src) => installOnDemandPurgeWrapper(src, basePath), // purge the edge on Pages Router res.revalidate, upstream of render
    installIsrFallbackWrapper, // serve the build-time or last good page when an ISR render fails
  ];
}

/**
 * Bundles the Amplify cache handler into the compute app's `.next` dist directory
 * and patches the inlined Next.js configuration in the generated `server.cjs`
 * so the handler is used at runtime. Invoked from `adapter.onBuildComplete`
 * after the compute bundle has been generated.
 *
 * The handler is copied into `<computeAppDir>/.next/` (not `computeAppDir`
 * itself) so the `__dirname`-anchored `cacheHandler` expression written into
 * `server.cjs` (see {@link patchInlinedConfig}) resolves to it at runtime.
 *
 * Skips cleanly (without error) when the Next.js version is unsupported
 * (< 16.2.0) or when the customer already configured a custom `cacheHandler`.
 *
 * Throws a descriptive error when the cache handler source file cannot be
 * located, when the generated `server.cjs` is missing, or when the inlined
 * configuration cannot be patched. The `server.cjs` patch is applied only after
 * the handler file copy succeeds.
 */
export async function bundleCacheHandler(
  ctx: BuildContext,
  computeAppDir: string,
): Promise<void> {
  if (!isCacheHandlerSupported(ctx.nextVersion)) {
    return;
  }

  if (hasCustomerCacheHandler(ctx.config)) {
    return;
  }

  const sourcePath = resolveCacheHandlerSource();
  const destDir = path.join(computeAppDir, CACHE_HANDLER_DIST_DIR);
  await fsp.mkdir(destDir, { recursive: true });
  const destPath = path.join(destDir, CACHE_HANDLER_FILENAME);
  await fsp.copyFile(sourcePath, destPath);

  const serverCjsPath = path.join(computeAppDir, "server.cjs");
  let serverCjsSource: string;
  try {
    serverCjsSource = await fsp.readFile(serverCjsPath, "utf-8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Unable to read the generated server.cjs at ${serverCjsPath} while ` +
        `bundling the Amplify cache handler: ${reason}`,
    );
  }

  const basePath: string = ctx.config?.basePath ?? "";
  const patched = serverCjsTransforms(basePath).reduce(
    (src, transform) => transform(src),
    serverCjsSource,
  );
  await fsp.writeFile(serverCjsPath, patched);
}

/**
 * Resolves the absolute path to the bundled `amplify-cache-handler.cjs` source
 * file using the same runtime-file search pattern as the compute generator: the
 * file is colocated with this module in `runtime/` (in the packaged `dist`
 * layout) or available at `../src/runtime/` (in the local `src` layout).
 *
 * Throws a descriptive error naming the missing file when it cannot be located.
 */
function resolveCacheHandlerSource(): string {
  const searchPaths = ["runtime", path.join("..", "src", "runtime")];
  const candidates = searchPaths.map((rel) =>
    path.join(__dirname, rel, CACHE_HANDLER_FILENAME),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Amplify cache handler source ${CACHE_HANDLER_FILENAME} not found. ` +
      `Searched: ${candidates.join(", ")}`,
  );
}

/**
 * Returns the index just past the closing `}` of the object literal that begins
 * at `start` (which must point at the opening `{`). Brace counting respects JSON
 * string literals and escape sequences so braces inside string values are
 * ignored. Returns `-1` if no balanced closing brace is found.
 */
function findObjectLiteralEnd(source: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < source.length; i++) {
    const char = source[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
  }

  return -1;
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

function parseVersion(version: string): ParsedVersion | null {
  if (typeof version !== "string") {
    return null;
  }

  const core = version
    .trim()
    .replace(/^[v=]+/, "")
    .split(/[-+]/)[0];
  const match = core.match(/^(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!match) {
    return null;
  }

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] !== undefined ? Number(match[3]) : 0,
  };
}

/**
 * Build-time configuration helpers for integrating the Amplify cache provider
 * with the Astro (>= 7.0.0) `cache.provider` configuration field.
 *
 * Astro resolves `cache.provider.entrypoint` from the config object during its
 * own build and bundles the referenced module into the SSR output. The adapter
 * therefore sets `config.cache.provider` in the `astro:config:done` hook and
 * lets Astro pull the provider module into `dist/server`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Filename of the bundled Amplify cache provider runtime module that Astro
 * resolves and bundles into the SSR compute output.
 */
export const CACHE_PROVIDER_FILENAME = "amplify-cache-provider.js";

/** Minimum Astro version that supports the stable Cache Provider API. */
const MIN_SUPPORTED_VERSION = { major: 7, minor: 0, patch: 0 };

/**
 * Serializable runtime options passed to the Amplify cache provider factory at
 * runtime via the `config` field of the {@link CacheProviderConfig}.
 */
export interface AmplifyCacheProviderRuntimeConfig {
  /**
   * Optional override of the cache invalidation API base URL (takes precedence
   * over the platform-injected `AMPLIFY_API_ENDPOINT` and the standard
   * regional endpoint derived from `AWS_REGION`).
   */
  apiEndpoint?: string;
}

/**
 * The `{ entrypoint, config }` object assigned to `cache.provider` in the Astro
 * config. `entrypoint` is the absolute path Astro resolves to the provider
 * runtime module; `config` is the serializable options object passed to the
 * provider factory at runtime.
 */
export interface CacheProviderConfig {
  entrypoint: string;
  config: AmplifyCacheProviderRuntimeConfig;
}

/**
 * Returns `true` when the resolved Astro config already declares a
 * `cache.provider`, i.e. the customer has configured a custom cache provider.
 * Returns `false` when `cache` or `cache.provider` is absent (`undefined` or
 * `null`).
 */
export function hasCustomerCacheProvider(config: Record<string, any>): boolean {
  const provider = config?.cache?.provider;
  return provider !== undefined && provider !== null;
}

/**
 * Returns `true` when `astroVersion` is `>= 7.0.0`. Pre-release and build
 * metadata suffixes are ignored for the comparison (e.g. `7.0.0-beta.1` is
 * treated as `7.0.0`). Returns `false` for versions that cannot be parsed.
 */
export function isCacheProviderSupported(astroVersion: string): boolean {
  const parsed = parseVersion(astroVersion);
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
 * Returns `true` when `astroVersion` is `>= 6.0.0`: the first Astro with the
 * `"auto"` adapter entrypoint and `astro/app/entrypoint`.
 */
export function supportsAutoEntrypoint(astroVersion: string): boolean {
  const parsed = parseVersion(astroVersion);
  return parsed !== null && parsed.major >= 6;
}

/**
 * Resolves the absolute path to the bundled Amplify cache provider runtime module
 * relative to this module via `import.meta.url`, mirroring the
 * `SERVER_ENTRYPOINT` resolution in `integration.ts` and
 * `ComputeGenerator.resolveRuntimeFile`. The module is colocated with this
 * helper under `runtime/` in the packaged `dist` layout, or available at
 * `../src/runtime/` / `../runtime/` in the local `src` layout.
 *
 * Resolving through `import.meta.url` (rather than a bare package specifier) is
 * mandatory because the package may be republished under a different bare
 * name; a literal specifier would not survive such a rename.
 *
 * Throws a descriptive error naming the missing module when it cannot be
 * located in any search path.
 */
export function resolveCacheProviderEntrypoint(): string {
  const searchPaths = [
    "runtime",
    path.join("..", "src", "runtime"),
    path.join("..", "runtime"),
  ];
  const candidates = searchPaths.map((rel) =>
    path.join(__dirname, rel, CACHE_PROVIDER_FILENAME),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Amplify cache provider runtime module ${CACHE_PROVIDER_FILENAME} not found. ` +
      `Searched: ${candidates.join(", ")}`,
  );
}

/**
 * Builds the {@link CacheProviderConfig} to assign to `config.cache.provider`,
 * or returns `undefined` when the adapter should not configure the provider.
 *
 * The provider is configured if and only if the Astro version is `>= 7.0.0`
 * and the customer has not already configured a `cache.provider`. In every
 * other case this returns `undefined` and never mutates the existing config.
 */
export function buildAmplifyCacheProviderConfig(
  config: Record<string, any>,
  astroVersion: string,
): CacheProviderConfig | undefined {
  if (!isCacheProviderSupported(astroVersion)) {
    return undefined;
  }

  if (hasCustomerCacheProvider(config)) {
    return undefined;
  }

  return {
    entrypoint: resolveCacheProviderEntrypoint(),
    config: {},
  };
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

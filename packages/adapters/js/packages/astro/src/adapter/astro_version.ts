/**
 * Detection of the Astro version the adapter is building against, used to gate
 * version-dependent behavior such as the Amplify cache provider
 * (see `cache_provider_config.ts`).
 */

import * as nodefsSync from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * Returned when the Astro version cannot be determined. Every version gate
 * treats it as unsupported.
 */
export const UNKNOWN_ASTRO_VERSION = "unknown";

/**
 * Version of the Astro package building the app (e.g. "5.17.3"), read verbatim
 * from `astro/package.json`, or {@link UNKNOWN_ASTRO_VERSION}.
 *
 * Resolution is tried from two anchors, in order:
 *
 * 1. The app root (`config.root`), when supplied. `astro build` runs from the
 *    app, so the Astro resolvable from there is the instance running the build
 *    and loading this integration.
 * 2. This module. `astro` is a peer dependency, so in a normal install this
 *    resolves the same package as (1); it covers layouts where the app root
 *    cannot see Astro (isolated node_modules, a relocated app root).
 *
 * The app root goes first because a `file:`/`npm link` install, or a pnpm
 * store, can give the adapter's own directory a different Astro than the app;
 * gating on that version would misconfigure the cache provider.
 */
export function detectAstroVersion(appRoot?: string): string {
  const anchors: string[] = [];
  if (appRoot) {
    // createRequire wants a file path; the file need not exist — resolution
    // walks up from its directory.
    anchors.push(path.join(appRoot, "package.json"));
  }
  anchors.push(import.meta.url);

  for (const anchor of anchors) {
    const version = readAstroVersion(anchor);
    if (version) {
      return version;
    }
  }

  console.log(
    "[astro] Warning: could not detect the installed Astro version; treating as unsupported",
  );
  return UNKNOWN_ASTRO_VERSION;
}

/** The `version` of the `astro` package resolvable from `anchor`, or undefined. */
function readAstroVersion(anchor: string): string | undefined {
  try {
    const requireFrom = createRequire(anchor);
    const packageJsonPath = requireFrom.resolve("astro/package.json");
    const raw = nodefsSync.readFileSync(packageJsonPath, "utf-8");
    const parsed = JSON.parse(raw) as { version?: string };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Unresolvable, unreadable, or malformed package.json — try the next anchor.
  }
  return undefined;
}

/** Astro App gained trailing-slash redirects in 5.2.0. Unknown/prerelease
 * versions keep hosting redirects rather than assuming runtime support.
 */
export function supportsTrailingSlashRedirect(astroVersion: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/.exec(astroVersion);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 5 || (major === 5 && minor >= 2);
}

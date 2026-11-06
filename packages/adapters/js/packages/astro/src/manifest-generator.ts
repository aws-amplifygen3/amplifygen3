/**
 * COMPATIBILITY SHIM
 *
 * This module preserves the old generateManifest() API that accepts Astro's
 * structured route data (ManifestInput). It transforms the input into an
 * AstroBuildOutput and delegates to the ManifestGenerator class.
 *
 * This exists so that existing tests importing `generateManifest` from this
 * module continue to work. New code should use the ManifestGenerator class
 * from ./adapter/manifest_generator.js directly.
 */
import type {
  HostingManifest,
  ImageSettings,
} from "@aws-amplifygen3/deployment-manifest";
import { ManifestGenerator } from "./adapter/manifest_generator.js";
import { detectErrorPages } from "./adapter/astro_build_analyzer.js";
import type {
  AstroRedirectRule,
  ErrorPageInfo,
} from "./adapter/astro_build_analyzer.js";
import type {
  AstroBuildOutput,
  PageInfo,
  SSRRouteInfo,
  TrailingSlashMode,
} from "./types/astro_types.js";

// Re-export types and helpers that tests may import
export type { TrailingSlashMode } from "./types/astro_types.js";
export {
  validateRouteRegex,
  validateCacheControl,
  toTrailingSlashRegex,
  createSlashRedirect,
} from "./adapter/manifest_generator.js";

export interface ManifestInput {
  /** Routes from astro:build:done hook */
  routes: any[];
  /** Prerendered pages from astro:build:done hook */
  pages: Array<{ pathname: string }>;
  /** Compute function name */
  computeName: string;
  /** Base path from Astro config */
  basePath: string;
  /** Trailing slash mode from Astro config */
  trailingSlash: string;
  /** Whether any SSR routes exist */
  hasSSR: boolean;
  /** Image optimization settings extracted from Astro config */
  imageSettings?: ImageSettings;
  /**
   * The route Astro mounts its image endpoint on (`image.endpoint.route`).
   * Defaults to Astro's own default; the optimizer route must match whatever the
   * image service emits URLs for.
   */
  imageEndpointRoute?: string;
}

/**
 * Generates the Amplify deployment manifest from Astro's structured route data.
 *
 * This is a compatibility wrapper: it translates Astro's hook-provided route
 * objects into AstroBuildOutput format, then delegates to ManifestGenerator.
 */
export function generateManifest(input: ManifestInput): HostingManifest {
  const { routes, computeName, basePath, hasSSR, imageSettings } = input;
  const tsMode = (input.trailingSlash || "ignore") as TrailingSlashMode;

  // ─── Transform hook data → AstroBuildOutput ─────────────────────────────
  const pagesMap: Record<string, PageInfo> = {};
  const ssrRoutesMap: Record<string, SSRRouteInfo> = {};
  const redirectRules: AstroRedirectRule[] = [];

  for (const route of routes) {
    // Collect redirect routes
    if (route.type === "redirect" && route.redirect) {
      const redirect =
        typeof route.redirect === "string"
          ? { destination: route.redirect, status: 301 }
          : route.redirect;

      // Pass the raw pathname to the redirect rule — transformRedirectRule
      // in ManifestGenerator will convert it to a proper regex via
      // convertRoutePatternStandalone. Do NOT pass patternRegex.source here
      // as that would cause double-escaping.
      let source: string;
      if (route.pathname) {
        source = route.pathname;
      } else if (route.route) {
        source = route.route;
      } else {
        continue;
      }

      redirectRules.push({
        source,
        destination: redirect.destination,
        statusCode: redirect.status ?? 301,
      });
      continue;
    }

    if (route.type === "fallback") continue;

    if (route.isPrerendered) {
      const routePath = route.pathname ?? route.route;
      // Skip routes that have no identifiable path — they can't be mapped
      if (!routePath && !(route.patternRegex instanceof RegExp)) continue;

      const effectivePath = routePath ?? "/";

      // Skip error pages from static page map — they're handled separately
      // via the errorPages array passed to ManifestGenerator.generate()
      if (effectivePath === "/404" || effectivePath === "/500") continue;

      let htmlPath: string;
      if (effectivePath === "/") {
        htmlPath = "index.html";
      } else {
        const cleanPath = effectivePath.replace(/^\//, "");
        htmlPath = `${cleanPath}/index.html`;
      }

      pagesMap[effectivePath] = {
        path: effectivePath,
        isStatic: true,
        isDynamic: !route.pathname,
        htmlPath,
      };
    } else {
      const routePath = route.pathname ?? route.route;
      // Skip routes that have no identifiable path
      if (!routePath && !(route.patternRegex instanceof RegExp)) continue;

      const effectivePath = routePath ?? "/";

      // Skip error pages from SSR routes — they're handled separately
      if (effectivePath === "/404" || effectivePath === "/500") continue;

      // Skip /_image endpoint — handled by imageOptimization route in manifest
      // when imageSettings are present
      if (effectivePath === "/_image") continue;
      // Only pass patternRegex for dynamic routes (no pathname). For routes
      // with a known pathname, let ManifestGenerator use convertRoutePattern()
      // which applies trailing slash adjustment correctly.
      let patternRegex: string | undefined;
      if (!route.pathname && route.patternRegex instanceof RegExp) {
        patternRegex = route.patternRegex.source;
      }

      ssrRoutesMap[effectivePath] = {
        path: effectivePath,
        isDynamic: !route.pathname,
        entrypoint: "server/entry.mjs",
        patternRegex,
        type: route.type ?? "page",
      };
    }
  }

  // Build a minimal AstroBuildOutput (staticAssets/clientScripts not needed
  // for manifest generation, only for static asset processing)
  const buildOutput: AstroBuildOutput = {
    buildMode: hasSSR ? "hybrid" : "static",
    pages: pagesMap,
    ssrRoutes: ssrRoutesMap,
    staticAssets: ["_astro/placeholder"], // Non-empty so _astro route is emitted
    clientScripts: [],
    astroVersion: "unknown",
    trailingSlash: tsMode,
    basePath,
  };

  // ─── Derive error pages from the pages array ───────────────────────────
  const errorPages: ErrorPageInfo[] = [];
  for (const page of input.pages) {
    if (page.pathname === "/404" || page.pathname === "/404/") {
      errorPages.push({
        sourcePath: "404.html",
        destFilename: "404.html",
        statusCode: 404,
      });
    }
    if (page.pathname === "/500" || page.pathname === "/500/") {
      errorPages.push({
        sourcePath: "500.html",
        destFilename: "500.html",
        statusCode: 500,
      });
    }
  }

  // ─── Delegate to the canonical ManifestGenerator ────────────────────────
  const manifestGenerator = new ManifestGenerator(computeName);
  return manifestGenerator.generate(
    buildOutput,
    errorPages,
    redirectRules,
    [], // rewrite rules
    tsMode,
    false, // hasMiddleware — not detectable from hook data alone
    basePath,
    imageSettings,
    input.imageEndpointRoute,
  );
}

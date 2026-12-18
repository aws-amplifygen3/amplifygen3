import type { Builder } from "@sveltejs/kit";
import {
  validateHostingManifest,
  type HostingManifest,
  type RouteConfiguration,
  type RouteTarget,
} from "@aws-amplifygen3/deployment-manifest";
import { validateRouteRegex } from "./route_pattern_converter.js";
import { escapeRegex } from "./escape_regex.js";
import { kitConfig } from "./kit_config.js";

/**
 * Cache policy for files that are not content-hashed (`static/` files and the
 * rest of `<appDir>/`): revalidate at the browser, cache an hour at the edge.
 */
const PUBLIC_ASSET_CACHE_CONTROL = "public, max-age=0, s-maxage=3600";

/** Cache policy for prerendered pages and endpoints. */
const PRERENDERED_CACHE_CONTROL = "public, max-age=3600";

/** Matches a concrete path in its decoded or URL-encoded spelling. */
export function exactPathPattern(urlPath: string): string {
  const encoded = urlPath.split("/").map(encodeURIComponent).join("/");
  const escaped = escapeRegex(urlPath);
  return encoded === urlPath
    ? `^${escaped}$`
    : `^(?:${escaped}|${escapeRegex(encoded)})$`;
}

export class ManifestGenerator {
  private computeName: string;

  constructor(computeName: string) {
    this.computeName = computeName;
  }

  generate(
    builder: Builder,
    publicAssetPaths: readonly string[] = [],
  ): HostingManifest {
    const routes: RouteConfiguration[] = [];
    const kit = kitConfig(builder);
    const base = kit.paths.base;
    const escapedBase = escapeRegex(base);
    const appDir = escapeRegex(kit.appDir);

    // Only `<appDir>/immutable/` holds content-hashed files.
    const immutableRoute: RouteConfiguration = {
      source: `^${escapedBase}/${appDir}/immutable/.*$`,
      target: {
        kind: "static",
        cacheControl: "public, max-age=31536000, immutable",
      },
      fallback: { kind: "static" },
    };
    validateRouteRegex(immutableRoute.source);
    routes.push(immutableRoute);

    // The rest of `<appDir>/` mixes files (version.json, prerendered remote
    // function results under remote/) with URLs only SvelteKit's server
    // answers: env.js, which prerendered pages import before hydrating when
    // the app reads dynamic public env, and remote function calls.
    const appDirRoute: RouteConfiguration = {
      source: `^${escapedBase}/${appDir}/.*$`,
      target: { kind: "static", cacheControl: PUBLIC_ASSET_CACHE_CONTROL },
      fallback: { kind: "compute", computeName: this.computeName },
    };
    validateRouteRegex(appDirRoute.source);
    routes.push(appDirRoute);

    // Files from the app's `static/` directory (robots.txt, favicons, the
    // service worker). Claimed static-first: the catch-all below is
    // compute-first, and SvelteKit's server answers an unknown path with a 404
    // rather than a miss, so the catch-all's static fallback never runs.
    for (const assetPath of publicAssetPaths) {
      const pattern = exactPathPattern(`${base}${assetPath}`);
      validateRouteRegex(pattern);
      routes.push({
        source: pattern,
        target: {
          kind: "static",
          cacheControl: PUBLIC_ASSET_CACHE_CONTROL,
        },
        fallback: { kind: "compute", computeName: this.computeName },
      });
    }

    // `prerendered.paths` is pages ∪ assets (prerendered endpoints such as
    // sitemap.xml) ∪ redirects. A redirect is a path the crawler reached that
    // answered with a redirect (a gated /account whose `handle` hook sent it to
    // /login); SvelteKit writes a <meta refresh> stub for it. Emitting that as a
    // public static route would serve the stub from the edge cache and the
    // compute — the gate — would never run, so redirects fall through to the
    // catch-all.
    //
    // A page's URL (`/about`) is not its file (`about.html`, or
    // `faq/index.html`), so a page is a rewrite to the file SvelteKit wrote. An
    // asset's URL is its file (`/sitemap.xml`), so it stays a static route.
    // StaticAssetProcessor places `writePrerendered` output under paths.base,
    // so the rewrite target carries the base path too.
    //
    // The router resolves a rewrite target against the route table again, so
    // the file needs a static route of its own: without it `/about.html` falls
    // to the compute catch-all, and SvelteKit's server has no route for a
    // prerendered page.
    const fallback: RouteTarget = {
      kind: "compute",
      computeName: this.computeName,
    };
    const prerenderedPaths = new Set(builder.prerendered.paths);
    // Prerendered remote function results live under the app directory, whose
    // route above already serves them; an exact route here could never match.
    const appDirPrefix = `${base}/${kit.appDir}/`;
    for (const pagePath of prerenderedPaths) {
      if (builder.prerendered.redirects.has(pagePath)) continue;
      if (pagePath.startsWith(appDirPrefix)) continue;
      const pattern = exactPathPattern(pagePath);
      validateRouteRegex(pattern);
      const page = builder.prerendered.pages.get(pagePath);
      if (!page) {
        routes.push({
          source: pattern,
          target: { kind: "static", cacheControl: PRERENDERED_CACHE_CONTROL },
          fallback,
        });
        continue;
      }
      const fileUrl = `${base}/${page.file}`;
      routes.push({
        source: pattern,
        target: {
          kind: "rewrite",
          targetUri: fileUrl,
          cacheControl: PRERENDERED_CACHE_CONTROL,
        },
        fallback,
      });
      if (!prerenderedPaths.has(fileUrl)) {
        const filePattern = exactPathPattern(fileUrl);
        validateRouteRegex(filePattern);
        routes.push({
          source: filePattern,
          target: { kind: "static", cacheControl: PRERENDERED_CACHE_CONTROL },
          fallback,
        });
      }
    }

    const catchAllRoute: RouteConfiguration = {
      source: "^/.*$",
      target: {
        kind: "compute",
        computeName: this.computeName,
      },
      fallback: { kind: "static" },
    };
    validateRouteRegex(catchAllRoute.source);
    routes.push(catchAllRoute);

    const manifest: HostingManifest = {
      version: 1,
      routes,
      compute: {
        [this.computeName]: {
          runtime: "NodeJs-24.x",
          directory: `compute/${this.computeName}`,
          entrypoint: "index.js",
        },
      },
      staticAssets: "static",
    };

    validateHostingManifest(manifest);

    return manifest;
  }
}

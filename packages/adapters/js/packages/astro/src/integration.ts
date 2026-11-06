import * as nodefs from "node:fs/promises";
import * as nodefsSync from "node:fs";
import * as path from "path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";
import type { ImageSettings } from "@aws-amplifygen3/deployment-manifest";
import { extractImageSettings } from "./image-settings.js";
import {
  decideImageServiceAdaptation,
  amplifyImageServicePatch,
  amplifyServesImages,
} from "./image-service-setup.js";
import {
  buildAmplifyCacheProviderConfig,
  hasCustomerCacheProvider,
  isCacheProviderSupported,
  supportsAutoEntrypoint,
} from "./adapter/cache_provider_config.js";
import { basedIndexPattern } from "./adapter/base_path.js";
import {
  detectAstroVersion,
  UNKNOWN_ASTRO_VERSION,
} from "./adapter/astro_version.js";
import type { AstroRedirectRule } from "./adapter/astro_build_analyzer.js";
import { extractRouteParams } from "./adapter/astro_build_analyzer.js";
import type {
  AstroBuildOutput,
  PageInfo,
  SSRRouteInfo,
  TrailingSlashMode,
} from "./types/astro_types.js";

export { extractImageSettings } from "./image-settings.js";

const LOG_PREFIX = "[astro]";

function log(message: string): void {
  console.log(`${LOG_PREFIX} ${message}`);
}

export interface AmplifyAdapterOptions {
  computeName?: string;
  /**
   * Where the app's middleware runs. Same name and values as Astro's own adapter
   * feature and as `@astrojs/vercel`, so an app moving between hosts keeps the
   * spelling it already has: `adapter: amplifyAdapter({ middlewareMode: "edge" })`.
   *
   *   - `"classic"` (default, Astro's default too): middleware is part of the server
   *     bundle. Prerendered pages have it applied at build time and are then served
   *     from static output; on-demand routes run it per request with the full
   *     context, so `await next()` can post-process the real response.
   *   - `"edge"`: middleware is deployed as its own compute and consulted before the
   *     router resolves a route, so it intercepts static hits too, and a redirect or
   *     rewrite no longer depends on the request reaching the render. In exchange
   *     `await next()` cannot post-process a response that does not exist yet, and
   *     `Astro.locals` crosses to the render as a signed header.
   *
   * Opt-in, defaulting to `"classic"`: that is Astro's own default, what every
   * existing deployment already behaves like, and `"edge"` is a deliberate change of
   * where interception happens.
   */
  middlewareMode?: MiddlewareMode;
  /**
   * Which requests the edge middleware compute is consulted for.
   *
   *   - `"all"` (default): every request — pages, paths no route claims, `public/`
   *     assets, the hashed `_astro/*` output and optimized images alike. This is the
   *     point of running middleware ahead of routing, and it is the only setting under
   *     which authorization actually holds: `preCache` runs BEFORE the cache is
   *     consulted, so it is the one place a private image can be kept from being served
   *     from cache to a viewer who should not see it. Classic mode shows middleware less
   *     than this, but only because of where it runs — not because anyone decided those
   *     requests should be unprotected.
   *   - `"routes"`: the app's own routes plus any path no route claims, skipping
   *     `_astro/*`, the optimizer's image endpoint, and the `public/` assets the build
   *     actually emitted — named from the output tree, so a URL that merely looks like a
   *     file (`/legacy/feed.xml`) still reaches middleware and can be rewritten or
   *     redirected, exactly as it can in classic mode. Cheaper — no compute hop per
   *     asset — and it keeps a blanket redirect from answering a stylesheet with a 302.
   *     Choose it when middleware is not doing authorization.
   *
   * Either way, coverage stops at the app's `base`: an app mounted at `/docs` owns that
   * path and everything under it, and the manifest routes nothing else to it, so its
   * middleware is never handed URLs belonging to whatever else the domain hosts.
   *
   * Only meaningful with `middlewareMode: "edge"`; classic middleware runs inside the
   * render, where Astro decides what it sees.
   */
  middlewareMatch?: MiddlewareMatch;
}

/** How widely the edge middleware compute is consulted. See `middlewareMatch`. */
export type MiddlewareMatch = "routes" | "all";

/** Astro 6 names these modes; Astro 5 spells the same choice `edgeMiddleware`. */
export type MiddlewareMode = "classic" | "edge";

// Absolute path to the runtime server entry, resolved relative to this
// module. After tsc, this file lives at dist/integration.js and the
// runtime entry lives at dist/runtime/server.js. Resolving via
// import.meta.url avoids depending on the package name — a literal
// `<package-name>/runtime/server` string only resolves where the package is
// installed under exactly that name.
const SERVER_ENTRYPOINT = fileURLToPath(
  new URL("./runtime/server.js", import.meta.url),
);
// Astro >= 6 entry (`entrypointResolution: "auto"`); it reads the manifest
// through `astro/app/entrypoint`, which Astro 5 does not provide.
const AUTO_SERVER_ENTRYPOINT = fileURLToPath(
  new URL("./runtime/entry.js", import.meta.url),
);

/**
 * Transforms Astro's structured route data from the astro:build:done hook
 * into an AstroBuildOutput consumed by StaticAssetProcessor, ComputeGenerator,
 * and ManifestGenerator.
 *
 * IMPORTANT: When `adapterFeatures.buildOutput` is "server", Astro reports
 * ALL routes as `isPrerendered: false` even though it still pre-renders pages
 * with `export const prerender = true`. We cross-reference with the actual
 * HTML files on disk to determine which routes are truly pre-rendered.
 *
 * Exported for unit testing of the build-time route classification logic.
 */
export function buildOutputFromHookData(
  routes: any[],
  distDir: string,
  basePath: string,
  trailingSlash: TrailingSlashMode,
  hasSSR: boolean,
  serverEntryUrl?: URL,
  astroVersion: string = "unknown",
): AstroBuildOutput {
  const pagesMap: Record<string, PageInfo> = {};
  const ssrRoutes: Record<string, SSRRouteInfo> = {};

  // Derive the server entrypoint relative to the dist directory.
  // Astro 6 may provide a custom entry URL via the astro:build:ssr hook;
  // Astro 5 always uses server/entry.mjs.
  const entrypoint = serverEntryUrl
    ? path.relative(distDir, fileURLToPath(serverEntryUrl))
    : "server/entry.mjs";

  // Discover pre-rendered HTML files from the filesystem.
  // With buildOutput: "server", Astro puts pre-rendered pages in dist/client/
  // (or dist/ root for static-only builds). We scan for HTML to determine
  // which routes are actually pre-rendered vs SSR.
  const prerenderedPaths = discoverPrerenderedPaths(distDir);
  // Every non-HTML file in the output tree, used below to find `public/` assets
  // that collide with an on-demand route path.
  const emittedFiles = collectEmittedFilePaths(distDir);
  const routeOutputPaths = new Set<string>();
  // Built files that must beat any compute route to the path (see the type doc).
  const staticFirstPaths: string[] = [];

  for (const route of routes) {
    if (route.type === "redirect") continue;
    if (route.type === "fallback") continue;

    // Field names vary across Astro versions / route-data shapes:
    //  - the string template is `route` (or a string `pattern` in some shapes)
    //  - the compiled matcher is `patternRegex` or `pattern` (a RegExp)
    //  - the pre-render flag is `isPrerendered` or `prerender`
    // Resolve each defensively so the integration path is self-sufficient.
    const concretePath: string | undefined = route.pathname;
    const matcher: RegExp | undefined =
      route.patternRegex instanceof RegExp
        ? route.patternRegex
        : route.pattern instanceof RegExp
          ? route.pattern
          : undefined;
    const templateStr: string | undefined =
      route.route ??
      (typeof route.pattern === "string" ? route.pattern : undefined);
    // Evidence that this route was prerendered, in order of authority:
    //
    //   1. `distURL` — the files Astro says THIS route emitted. Per-route, so it
    //      cannot mistake another route's output, or a `public/` asset, for this
    //      one's.
    //   2. HTML on disk at this path (pages only) — concrete, and it outranks a
    //      false flag because `astro:build:done` OMITS `isPrerendered`, making
    //      "absent" and "explicitly false" indistinguishable downstream.
    //   3. `isPrerendered === true` — carried by `astro:routes:resolved`, which
    //      does not carry `distURL`.
    //
    // Endpoints never consult disk: their output is not HTML, and matching any
    // non-HTML file would let `public/feed/news.xml` pass for the output of an
    // on-demand `/feed/[slug].xml` and wrongly drop the compute.
    const outputs = outputPathsOf(route);
    for (const output of outputs) {
      const claimed = routePathFromOutput(distDir, output);
      if (claimed) routeOutputPaths.add(claimed);
    }
    const prerenderFlag: boolean | undefined =
      route.isPrerendered ?? route.prerender;
    const isEndpointRoute = route.type === "endpoint";

    // ── Concrete routes: pathname is known ──────────────────────────────
    if (concretePath) {
      const isPrerendered =
        outputs.length > 0 ||
        (!isEndpointRoute && prerenderedPaths.has(concretePath)) ||
        prerenderFlag === true;

      // A prerendered ENDPOINT is served from the static output. Astro strips the
      // page function for prerendered routes, so the compute cannot render it —
      // hence an explicit static route and no compute route for this path.
      //
      // The route's own pathname is the fallback when Astro gave us no `distURL`:
      // that happens on the `astro:routes:resolved` path, which carries
      // `isPrerendered` and `pathname` but no outputs. Without it the endpoint
      // would have no route of its own, leaving it to the catch-all — which serves
      // the file today, but loses to any dynamic compute route whose pattern also
      // matches (`/[...all].xml` over `/feed.xml`), and that compute cannot render
      // it.
      if (isPrerendered && isEndpointRoute) {
        const emittedPaths = outputs
          .map((output) => routePathFromOutput(distDir, output))
          .filter((emitted): emitted is string => emitted !== undefined);
        staticFirstPaths.push(
          ...(emittedPaths.length > 0 ? emittedPaths : [concretePath]),
        );
        continue;
      }

      if (isPrerendered) {
        const htmlOutputs = outputs
          .map((output) => path.relative(distDir, output))
          .map((relative) => relative.split(path.sep).join("/"))
          .map((relative) =>
            relative.startsWith("client/")
              ? relative.slice("client/".length)
              : relative,
          )
          .filter((relative) => relative.endsWith(".html"));

        pagesMap[concretePath] = {
          path: concretePath,
          isStatic: true,
          isDynamic: false,
          htmlPath:
            htmlOutputs[0] ?? resolvePrerenderedHtmlPath(distDir, concretePath),
        };

        // A concrete route can emit MORE than one page: Astro's i18n `fallback`
        // builds the default-locale page under each fallback locale too, and lists
        // both under this route's `distURL` (`about/index.html` plus
        // `fr/about/index.html`). Registering only the first left the others to the
        // catch-all — served, but with catch-all caching and no protection from a
        // compute route claiming the path first.
        for (const output of outputs) {
          const extraPath = routePathFromOutput(distDir, output);
          if (!extraPath || extraPath === concretePath) continue;
          if (pagesMap[extraPath]) continue;
          pagesMap[extraPath] = {
            path: extraPath,
            isStatic: true,
            isDynamic: false,
            htmlPath: resolvePrerenderedHtmlPath(distDir, extraPath),
          };
        }
      } else {
        // Concrete SSR route: do NOT pass patternRegex so ManifestGenerator
        // re-derives the pattern via convertRoutePattern and applies the
        // configured trailing-slash behavior.
        ssrRoutes[concretePath] = {
          path: concretePath,
          isDynamic: false,
          entrypoint,
          patternRegex: undefined,
          type: route.type ?? "page",
        };
      }
      continue;
    }

    // ── Dynamic routes: no concrete pathname (e.g. /blog/[slug]) ─────────
    // Skip routes with no identifiable template at all — they can't be mapped.
    if (!templateStr) continue;

    // Each emitted output is a concrete child of this template. Taking them from
    // `distURL` rather than pattern-matching a directory scan is what keeps a
    // `public/` file (say `public/feed/news.xml` against `/feed/[slug].xml`) from
    // masquerading as prerendered output and wrongly dropping the compute.
    let prerenderedChildren = 0;
    for (const output of outputs) {
      const childPath = routePathFromOutput(distDir, output);
      if (!childPath) continue;
      prerenderedChildren++;
      // Endpoints emit their own file rather than HTML, so they get no page entry.
      // They get a static route of their own instead, which is what lets the
      // template keep a compute route below without shadowing the built files.
      if (isEndpointRoute) {
        staticFirstPaths.push(childPath);
      }
      if (route.type !== "endpoint") {
        pagesMap[childPath] = {
          path: childPath,
          isStatic: true,
          isDynamic: false,
          htmlPath: resolvePrerenderedHtmlPath(distDir, childPath),
        };
      }
    }

    // No per-route outputs: fall back to matching the pattern against HTML
    // discovered on disk. Pages only, per the note above. When Astro handed us the
    // template as a string rather than a RegExp — the `astro:routes:resolved`
    // shape — derive one, or every prerendered child would be missed.
    const childMatcher = matcher ?? matcherFromTemplate(templateStr);
    if (prerenderedChildren === 0 && !isEndpointRoute && childMatcher) {
      for (const childPath of findPrerenderedChildren(
        childMatcher,
        prerenderedPaths,
      )) {
        prerenderedChildren++;
        pagesMap[childPath] = {
          path: childPath,
          isStatic: true,
          isDynamic: false,
          htmlPath: resolvePrerenderedHtmlPath(distDir, childPath),
        };
      }
    }

    ssrRoutes[templateStr] = {
      path: templateStr,
      isDynamic: true,
      entrypoint,
      patternRegex: matcher ? matcher.source : undefined,
      type: route.type ?? "page",
      // Not evidence the app needs a server: its output is already built, or the
      // route is one Astro injects into every app.
      prerenderedFallback:
        prerenderedChildren > 0 ||
        prerenderFlag === true ||
        ASTRO_INJECTED_ROUTES.has(templateStr),
    };
  }

  // A page Astro REPORTED but did not WRITE. Seen with i18n `fallback`: when
  // `src/pages/es/index.astro` exists alongside `fallback: { es: "en" }`, the en
  // route's `distURL` still lists `es/index.html`, but Astro skips rendering it
  // ("conflicts with higher priority route") because the real page owns the
  // path. The real page is then on-demand or prerendered under its own route;
  // either way this entry describes a file that is not there, and copying it
  // failed the whole build with ENOENT. Drop it; the owning route handles it.
  for (const [routePath, info] of Object.entries(pagesMap)) {
    if (htmlExists(distDir, info.htmlPath)) continue;
    delete pagesMap[routePath];
  }
  // Discover static assets from the dist directory on disk. We scan for
  // _astro/* files, client scripts, and other assets, trusting Astro's output
  // structure since the build just completed.
  // Astro version detected at astro:config:done (see detectAstroVersion).
  // Defaults to "unknown" when the caller does not supply a version, which is
  // treated as unsupported by version-gated behavior downstream.
  const staticAssets = discoverStaticAssets(distDir);
  const clientScripts = discoverClientScripts(distDir);

  // A file no route emitted is a `public/` asset. Where one collides with an
  // on-demand route, Astro serves the asset and the compute refuses the path, so
  // the manifest must route it to static first.
  for (const file of emittedFiles) {
    if (routeOutputPaths.has(file)) continue;
    for (const info of Object.values(ssrRoutes)) {
      if (info.prerenderedFallback) continue;
      if (!computeRouteClaims(info, file)) continue;
      staticFirstPaths.push(file);
      break;
    }
  }

  return {
    buildMode: hasSSR ? "hybrid" : "static",
    pages: pagesMap,
    ssrRoutes,
    staticFirstPaths: [...new Set(staticFirstPaths)],
    // Sorted so two builds of the same tree produce the same manifest.
    staticFilePaths: [...new Set(emittedFiles)].sort(),
    staticAssets,
    clientScripts,
    astroVersion,
    trailingSlash,
    basePath,
  };
}

/**
 * Resolves the on-disk HTML path for a pre-rendered route.
 *
 * Astro emits either `<path>/index.html` or `<path>.html`; this checks which
 * variant exists (in dist/client/ for server-mode builds, else dist/ root)
 * and returns the matching relative path. Falls back to the index.html
 * convention when neither is found.
 */
/** True when `htmlPath` (flattened, as stored on a page entry) exists under
 *  `dist/` or `dist/client/`, the two places Astro writes prerendered HTML. */
function htmlExists(distDir: string, htmlPath: string): boolean {
  return (
    nodefsSync.existsSync(path.join(distDir, htmlPath)) ||
    nodefsSync.existsSync(path.join(distDir, "client", htmlPath))
  );
}

function resolvePrerenderedHtmlPath(
  distDir: string,
  routePath: string,
): string {
  if (routePath === "/") return "index.html";

  const cleanPath = routePath.replace(/^\//, "");
  const clientDir = path.join(distDir, "client");
  const scanRoot = nodefsSync.existsSync(clientDir) ? clientDir : distDir;

  const indexVariant = path.join(scanRoot, cleanPath, "index.html");
  const flatVariant = path.join(scanRoot, `${cleanPath}.html`);

  if (nodefsSync.existsSync(indexVariant)) {
    return `${cleanPath}/index.html`;
  }
  if (nodefsSync.existsSync(flatVariant)) {
    return `${cleanPath}.html`;
  }
  return `${cleanPath}/index.html`;
}

/**
 * Finds the concrete pre-rendered paths produced by a dynamic route.
 *
 * A dynamic route (e.g. /blog/[slug]) exposes only its template via the build
 * hook, but getStaticPaths may have pre-rendered concrete pages to disk. This
 * tests the route's compiled pattern against every discovered HTML path and
 * returns the ones that match, so each can be registered as a static page.
 *
 * Discovered paths are stored without a trailing slash, while Astro patterns
 * frequently require one, so both forms are tested.
 */
function findPrerenderedChildren(
  matcher: RegExp,
  prerenderedPaths: Set<string>,
): string[] {
  const children: string[] = [];
  for (const candidate of prerenderedPaths) {
    // Error pages are emitted via detectErrorPages/generateErrorPageRoutes
    // with their own status codes — never fold them into a dynamic route even
    // if a broad catch-all pattern would match.
    if (candidate === "/404" || candidate === "/500") continue;
    if (matcher.test(candidate) || matcher.test(`${candidate}/`)) {
      children.push(candidate);
    }
  }
  return children;
}

/**
 * Discovers which route paths have pre-rendered HTML files on disk.
 *
 * With `buildOutput: "server"`, Astro puts pre-rendered HTML in dist/client/.
 * For static-only builds without a client/ directory, HTML is at the dist root.
 *
 * Returns a Set of route paths (e.g. "/", "/about", "/404") that have
 * corresponding HTML files.
 */
function discoverPrerenderedPaths(distDir: string): Set<string> {
  const paths = new Set<string>();

  // Astro server mode puts static assets in dist/client/
  const clientDir = path.join(distDir, "client");
  const scanRoot = nodefsSync.existsSync(clientDir) ? clientDir : distDir;

  // Recursively find all .html files
  collectHtmlPaths(scanRoot, "", paths);
  return paths;
}

/**
 * Recursively scans for HTML files and maps them back to route paths.
 * e.g. "index.html" → "/", "about/index.html" → "/about", "404.html" → "/404"
 */
function collectHtmlPaths(
  dir: string,
  relativePath: string,
  paths: Set<string>,
): void {
  if (!nodefsSync.existsSync(dir)) return;
  const entries = nodefsSync.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      // Skip _astro/ and server/ directories
      if (entry.name === "_astro" || entry.name === "server") continue;
      collectHtmlPaths(
        path.join(dir, entry.name),
        relativePath ? `${relativePath}/${entry.name}` : entry.name,
        paths,
      );
    } else if (entry.name.endsWith(".html")) {
      // Map HTML file back to route path:
      // index.html → "/" or "/<parent>"
      // foo.html → "/foo"
      // foo/index.html → "/foo"
      if (entry.name === "index.html") {
        paths.add(relativePath ? `/${relativePath}` : "/");
      } else {
        const name = entry.name.replace(/\.html$/, "");
        const routePath = relativePath
          ? `/${relativePath}/${name}`
          : `/${name}`;
        paths.add(routePath);
      }
    }
  }
}

/**
 * URL paths of every non-HTML file in the output tree.
 *
 * Used only to find `public/` assets that collide with an on-demand route: a file
 * here that no route lists in its `distURL` was copied from `public/`. Never used
 * to decide whether a route was prerendered — that is what `distURL` is for, and
 * conflating the two let a public file drop an endpoint's compute.
 */
function collectEmittedFilePaths(distDir: string): string[] {
  const paths: string[] = [];
  const clientDir = path.join(distDir, "client");
  const scanRoot = nodefsSync.existsSync(clientDir) ? clientDir : distDir;

  const walk = (dir: string, relative: string): void => {
    if (!nodefsSync.existsSync(dir)) return;
    for (const entry of nodefsSync.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "_astro" || entry.name === "server") continue;
        walk(
          path.join(dir, entry.name),
          relative ? `${relative}/${entry.name}` : entry.name,
        );
      } else if (!entry.name.endsWith(".html")) {
        paths.push(relative ? `/${relative}/${entry.name}` : `/${entry.name}`);
      }
    }
  };
  walk(scanRoot, "");
  return paths;
}

/**
 * Framework-injected routes that never imply the app needs a server.
 *
 * Astro registers these itself, and both are on-demand by nature, so counting
 * them as evidence of on-demand rendering would mean NO app is ever static. The
 * image endpoint is excluded by the caller, which knows the configured route.
 */
const ASTRO_INJECTED_ROUTES = new Set(["/_server-islands/[name]"]);

/**
 * The files a route actually emitted, from Astro's own `distURL`.
 *
 * This is the authoritative answer to "was this route prerendered, and to what?".
 * It is per-route, so unlike a directory scan it cannot confuse another route's
 * output — or a `public/` asset — for this route's. `astro:routes:resolved`
 * carries `isPrerendered` but no `distURL`; `astro:build:done` carries `distURL`
 * but no `isPrerendered`, which is where the "always false" reading of the flag
 * came from. Both are trusted, in that order of specificity.
 */
function outputPathsOf(route: any): string[] {
  const distURL = route?.distURL;
  if (!Array.isArray(distURL)) return [];
  return distURL
    .map((entry: unknown) => {
      if (entry instanceof URL) return fileURLToPath(entry);
      const text = String(entry);
      return text.startsWith("file:") ? fileURLToPath(new URL(text)) : text;
    })
    .filter((entry) => entry !== "");
}

/**
 * Whether the app ships a middleware module of its own.
 *
 * Astro reports one only in edge mode, so classic builds have to look — and the file's
 * presence is exactly what Astro itself resolves (`src/middleware.*`, or the directory
 * form).
 */
function hasAppMiddleware(projectRoot: string): boolean {
  const candidates = [
    "middleware.ts",
    "middleware.js",
    "middleware.mjs",
    "middleware/index.ts",
    "middleware/index.js",
  ];
  return candidates.some((candidate) =>
    nodefsSync.existsSync(path.join(projectRoot, "src", candidate)),
  );
}

/**
 * The app's routes, reduced to what middleware needs to attribute a request to one.
 *
 * Astro's compiled matcher is preferred and derived from the template only when absent
 * (see matcherFromTemplate). Redirects and fallbacks are skipped: the router resolves
 * those before middleware ever runs.
 *
 * Every pattern carries the app's `base`, because middleware is handed the DEPLOYED
 * path: Astro's patterns are base-less, so a based app matched nothing and
 * `context.params`, `routePattern` and `isPrerendered` all came out empty — while the
 * same middleware works in classic mode, where the render resolves the route.
 */
/** @internal Exported for testing only */
export function middlewareRouteTable(
  routes: any[],
  basePath: string,
): Array<{
  pattern: string;
  params: string[];
  route: string;
  prerendered: boolean;
}> {
  const table: Array<{
    pattern: string;
    params: string[];
    route: string;
    prerendered: boolean;
  }> = [];

  for (const route of routes) {
    if (route.type === "redirect" || route.type === "fallback") continue;

    const template: string | undefined =
      route.route ??
      (typeof route.pattern === "string" ? route.pattern : undefined) ??
      route.pathname;
    if (!template) continue;

    const matcher: RegExp | undefined =
      route.patternRegex instanceof RegExp
        ? route.patternRegex
        : route.pattern instanceof RegExp
          ? route.pattern
          : matcherFromTemplate(template);
    // The index route of a based app is the exception to plain prefixing: Astro's
    // pattern is `^\/$`, and `^/docs\/$` no longer matches `/docs` — the URL the
    // manifest routes to that very page, and the one customers link to. Middleware
    // then saw the homepage with no `routePattern` and no `isPrerendered`.
    const withBase = (source: string): string =>
      !basePath
        ? source
        : template === "/"
          ? basedIndexPattern(basePath)
          : `^${escapeRegExp(basePath)}${source.slice(1)}`;

    if (!matcher) {
      // A concrete route with no compiled matcher: its own path is the pattern.
      table.push({
        pattern: withBase(`^${escapeRegExp(template)}\\/?$`),
        params: [],
        route: template,
        prerendered: route.isPrerendered === true || route.prerender === true,
      });
      continue;
    }

    table.push({
      pattern: withBase(matcher.source),
      params: Array.isArray(route.params) ? route.params : [],
      route: template,
      prerendered: route.isPrerendered === true || route.prerender === true,
    });
  }
  return table;
}

/**
 * A matcher for an Astro route template, for use when no compiled RegExp is given.
 *
 * Route data normally carries one — `astro:build:done` as `pattern`,
 * `astro:routes:resolved` as `patternRegex` — but that is a courtesy of the hook
 * shape, not a property of the route, and a caller describing a route by template
 * alone still needs its children found. Without a matcher a prerendered dynamic route
 * expanded no children, so each already-built page fell through to a compute route
 * that cannot render it.
 *
 * Permissive, and safe to be: it runs against paths that were EMITTED, so
 * over-matching only claims files the app actually built — which is what Astro does
 * with them too.
 */
function matcherFromTemplate(template: string): RegExp | undefined {
  if (!template.includes("[")) return undefined;
  let pattern = "";
  let rest = template;
  while (rest.length > 0) {
    const open = rest.indexOf("[");
    if (open === -1) {
      pattern += escapeRegExp(rest);
      break;
    }
    pattern += escapeRegExp(rest.slice(0, open));
    const close = rest.indexOf("]", open);
    if (close === -1) {
      pattern += escapeRegExp(rest.slice(open));
      break;
    }
    const token = rest.slice(open, close + 1);
    if (token.startsWith("[...")) {
      pattern += ".+";
    } else if (token.startsWith("[[")) {
      // `[[optional]]` — the outer bracket pair closes one char later.
      pattern += "[^/]*";
      rest = rest.slice(close + 2);
      continue;
    } else {
      pattern += "[^/]+";
    }
    rest = rest.slice(close + 1);
  }
  try {
    return new RegExp(`^${pattern}\\/?$`);
  } catch {
    return undefined;
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether the compute route generated for this on-demand route would claim a path.
 *
 * Asks the ROUTE, not its `patternRegex`: that field is absent for every CONCRETE
 * on-demand route (they withhold it so the manifest derives the pattern and applies
 * trailing-slash config), so skipping routes without one narrowed this check to
 * dynamic templates. Verified on a deployment: `public/feed.xml` beside an on-demand
 * `/feed.xml` returned 404 while the file sat in the static output, because
 * `App.match()` refuses any path in `manifest.assets`.
 *
 * Three sources, in order of authority: Astro's compiled matcher, the same regex the
 * manifest derives from a template, then the route path itself.
 */
function computeRouteClaims(info: SSRRouteInfo, filePath: string): boolean {
  if (info.patternRegex) {
    try {
      return new RegExp(info.patternRegex).test(filePath);
    } catch {
      return false;
    }
  }
  const derived = matcherFromTemplate(info.path);
  if (derived) return derived.test(filePath);
  return info.path === filePath;
}

/**
 * Maps an emitted output file back to the URL path that serves it.
 *
 * `<dist>/client/blog/a/index.html` -> `/blog/a`, `<dist>/404.html` -> `/404`,
 * `<dist>/client/feed/all.xml` -> `/feed/all.xml`.
 */
function routePathFromOutput(
  distDir: string,
  outputPath: string,
): string | undefined {
  let relative = path.relative(distDir, outputPath).split(path.sep).join("/");
  if (relative === "" || relative.startsWith("..")) return undefined;
  if (relative.startsWith("client/"))
    relative = relative.slice("client/".length);
  if (relative.endsWith("/index.html")) {
    return `/${relative.slice(0, -"/index.html".length)}`;
  }
  if (relative === "index.html") return "/";
  if (relative.endsWith(".html")) {
    return `/${relative.slice(0, -".html".length)}`;
  }
  return `/${relative}`;
}

/**
 * Scans distDir for static asset paths (relative to distDir).
 * Looks in client/ for hybrid builds, or the root for static builds.
 */
function discoverStaticAssets(distDir: string): string[] {
  const assets: string[] = [];
  const clientDir = path.join(distDir, "client");

  // In hybrid/server mode, static assets are in dist/client/
  const scanRoot = nodefsSync.existsSync(clientDir) ? clientDir : distDir;

  // Find _astro/ files (hashed assets)
  const astroDir = path.join(scanRoot, "_astro");
  if (nodefsSync.existsSync(astroDir)) {
    collectFilesRelative(astroDir, "_astro", assets);
  }

  return assets;
}

/**
 * Discovers client-side JavaScript files from the build output.
 */
function discoverClientScripts(distDir: string): string[] {
  const scripts: string[] = [];
  const clientDir = path.join(distDir, "client");
  const scanRoot = nodefsSync.existsSync(clientDir) ? clientDir : distDir;

  const astroDir = path.join(scanRoot, "_astro");
  if (nodefsSync.existsSync(astroDir)) {
    const entries = nodefsSync.readdirSync(astroDir);
    for (const entry of entries) {
      if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
        scripts.push(`_astro/${entry}`);
      }
    }
  }
  return scripts;
}

/**
 * Recursively collects file paths relative to a base.
 */
function collectFilesRelative(
  dir: string,
  relativePath: string,
  results: string[],
): void {
  const entries = nodefsSync.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const relPath = `${relativePath}/${entry.name}`;
    if (entry.isDirectory()) {
      collectFilesRelative(path.join(dir, entry.name), relPath, results);
    } else {
      results.push(relPath);
    }
  }
}

/**
 * The app root directory from a resolved Astro config, or undefined when the
 * config carries none (only partial configs in tests; Astro always sets it).
 * `root` is a `file:` URL in Astro; a plain path is accepted too.
 */
function appRootFromConfig(config: {
  root?: URL | string;
}): string | undefined {
  const root = config?.root;
  if (root instanceof URL) return fileURLToPath(root);
  if (typeof root === "string" && root.length > 0) {
    return root.startsWith("file:") ? fileURLToPath(new URL(root)) : root;
  }
  return undefined;
}

/**
 * Transforms Astro's structured redirect routes into AstroRedirectRule[].
 *
 * Redirect info comes directly from Astro's route objects. This is
 * supplemented at build time by parseRedirects(), which reads the serialized
 * manifest in entry.mjs and _redirects files to catch redirects the hooks
 * don't expose.
 */
function extractRedirectRules(routes: any[]): AstroRedirectRule[] {
  const rules: AstroRedirectRule[] = [];

  for (const route of routes) {
    if (route.type !== "redirect" || !route.redirect) continue;

    const redirect =
      typeof route.redirect === "string"
        ? { destination: route.redirect, status: 301 }
        : route.redirect;

    // Extract a source pattern from the route
    let source: string;
    if (route.patternRegex instanceof RegExp) {
      source = route.patternRegex.source;
    } else if (route.pathname) {
      source = `^${route.pathname.replace(/[.+*?^${}()|[\]\\]/g, "\\$&")}$`;
    } else if (route.route) {
      source = route.route;
    } else {
      continue;
    }

    rules.push({
      source,
      destination: redirect.destination,
      statusCode: redirect.status ?? 301,
      params: Array.isArray(route.params)
        ? route.params
        : typeof route.route === "string"
          ? extractRouteParams(route.route)
          : [],
    });
  }

  return rules;
}

/**
 * Amplify Astro adapter integration.
 *
 * Customers add this to their astro.config.mjs:
 *   import amplify from '@aws-amplifygen3/adapter-astro';
 *   export default defineConfig({ adapter: amplify() });
 *
 * The default export is the documented entry point, matching every first-party
 * Astro adapter (`import node from '@astrojs/node'`, `import vercel from
 * '@astrojs/vercel'`) — so an app moving between hosts changes the module
 * specifier and nothing else. The `amplifyAdapter` named export is kept as an
 * alias for configs written against the earlier named-only surface.
 *
 * The integration hooks into Astro's build pipeline via the adapter API,
 * then delegates post-processing to StaticAssetProcessor, ComputeGenerator,
 * and ManifestGenerator.
 */
export function amplifyAdapter(
  options?: AmplifyAdapterOptions,
): AstroIntegration {
  const computeName = options?.computeName ?? "default";
  const middlewareMode: MiddlewareMode = options?.middlewareMode ?? "classic";
  const middlewareMatch: MiddlewareMatch = options?.middlewareMatch ?? "all";
  let astroConfig: any;
  let serverEntryUrl: URL | undefined;
  /** The middleware module Astro emits for this adapter, when the app has one. */
  let middlewareEntryUrl: URL | undefined;
  // Astro >= 5 moved route data out of `astro:build:done` (which now only
  // provides { pages, dir, assets }) into the `astro:routes:resolved` hook.
  // Capture the resolved routes here so buildOutputFromHookData can classify
  // SSR vs prerendered routes; without this the build output has zero SSR
  // routes and ComputeGenerator emits a static stub server.
  let resolvedRoutes: any[] = [];
  // Detected once in astro:config:done and reused by astro:build:done; the
  // installed Astro cannot change mid-build.
  let astroVersion = UNKNOWN_ASTRO_VERSION;
  return {
    name: "@aws-amplifygen3/adapter-astro",
    hooks: {
      // Astro's built-in service renders `/_image?href=...`, but Amplify routes
      // that path to an optimizer that requires `url` and reads the output
      // format from `format`, so an app that configures nothing ships images
      // that fail every optimizer request. Swap in a service that emits the
      // optimizer's shape, unless the app configured image handling itself.
      "astro:config:setup": ({ config, updateConfig }: any) => {
        const decision = decideImageServiceAdaptation(config);
        if (!decision.adapt) {
          log(
            `Leaving Astro's image configuration alone: ${decision.reason}. ` +
              "Images served through /_image must speak the Amplify optimizer's " +
              "query contract (url, w, format) to be optimized.",
          );
          return;
        }
        updateConfig(amplifyImageServicePatch(config));
      },

      "astro:routes:resolved": (params: any) => {
        if (Array.isArray(params?.routes)) {
          resolvedRoutes = params.routes;
        }
      },
      "astro:config:done": ({ config, setAdapter }) => {
        astroConfig = config;

        // Anchor version detection at the app root: that is where `astro build`
        // resolves Astro from, so it is the instance running this integration.
        astroVersion = detectAstroVersion(appRootFromConfig(config));
        const providerConfig = buildAmplifyCacheProviderConfig(
          config,
          astroVersion,
        );
        if (providerConfig) {
          const cacheConfig = config as any;
          cacheConfig.cache ??= {};
          cacheConfig.cache.provider = providerConfig;
          log(`Configured Amplify cache provider (Astro ${astroVersion})`);
        } else if (
          isCacheProviderSupported(astroVersion) &&
          hasCustomerCacheProvider(config)
        ) {
          // A supported Astro version, but the app already configures its own
          // cache.provider (e.g. the built-in memoryCache()). We deliberately
          // leave it untouched — but that means Amplify edge ISR (the
          // x-amplify-cache-tags header + ResetCache invalidation)
          // is NOT applied, and an in-process runtime provider like
          // memoryCache() will not survive across the serverless compute's
          // cold starts. Warn so the customer can opt into Amplify ISR by
          // removing their cache.provider.
          log(
            "Warning: a custom cache.provider is configured, so Amplify edge ISR " +
              "caching is disabled for this build. Remove cache.provider (e.g. " +
              "memoryCache()) to let the Amplify adapter manage caching.",
          );
        }

        setAdapter({
          name: "@aws-amplifygen3/adapter-astro",
          ...(supportsAutoEntrypoint(astroVersion)
            ? {
                entrypointResolution: "auto" as const,
                serverEntrypoint: AUTO_SERVER_ENTRYPOINT,
              }
            : {
                serverEntrypoint: SERVER_ENTRYPOINT,
                exports: ["default", "start"],
              }),
          supportedAstroFeatures: {
            staticOutput: "stable",
            hybridOutput: "stable",
            serverOutput: "stable",
          },
          adapterFeatures: {
            // In edge mode Astro hands the middleware module to `astro:build:ssr`, which
            // runs in its own compute ahead of routing. Astro still leaves it wired into
            // the server bundle; astro:build:done stubs that copy out (see
            // stripServerMiddleware), so it runs exactly once.
            edgeMiddleware: middlewareMode === "edge",
            buildOutput: "server",
            // Astro 6 renamed this choice to `middlewareMode` and ignores the old name;
            // Astro 5 does the reverse. Both are declared so one decision covers both
            // versions, and only the name missing from the installed types is cast.
            ...({ middlewareMode } as Record<string, unknown>),
          },
        });
      },

      "astro:build:ssr": (params: any) => {
        // Present only because this adapter declares `edgeMiddleware` — it is the
        // app's own middleware module, the same file the server manifest imports.
        if (params.middlewareEntryPoint) {
          middlewareEntryUrl = params.middlewareEntryPoint as URL;
        }
        // Astro 6 provides entryPoints map; Astro 5 does not
        if (params.entryPoints) {
          const defaultEntry = params.entryPoints.get("default");
          if (defaultEntry) {
            serverEntryUrl = defaultEntry;
          }
        }
      },

      "astro:build:done": async ({ dir, ...rest }: any) => {
        // Dynamic imports: these modules transitively load the fancy-regex WASM
        // (@aws-amplifygen3/deployment-manifest/regex) and other heavy deps. Deferring them prevents Vite's strict ESM loader
        // from choking on JSON import assertions when evaluating astro.config.mjs.
        const { StaticAssetProcessor } =
          await import("./adapter/static_asset_processor.js");
        const { ComputeGenerator } =
          await import("./adapter/compute_generator.js");
        const { ManifestGenerator } =
          await import("./adapter/manifest_generator.js");
        const { detectErrorPages, parseRedirects } =
          await import("./adapter/astro_build_analyzer.js");
        const { validateComputeBundleSize, validateStaticAssetSizes } =
          await import("./adapter/size_validator.js");

        // Astro >= 5 no longer passes `routes` to astro:build:done; fall back
        // to the routes captured in astro:routes:resolved.
        const routes =
          rest.routes && rest.routes.length > 0 ? rest.routes : resolvedRoutes;
        const distDir = fileURLToPath(dir);

        const projectRoot = fileURLToPath(astroConfig.root);
        const amplifyDir = path.join(projectRoot, ".amplify");

        log("Generating Amplify deployment output...");

        // Clean previous output
        if (nodefsSync.existsSync(amplifyDir)) {
          nodefsSync.rmSync(amplifyDir, { recursive: true, force: true });
        }
        await nodefs.mkdir(amplifyDir, { recursive: true });

        const basePath = (astroConfig.base?.replace(/\/$/, "") ?? "") as string;
        const trailingSlash = (astroConfig.trailingSlash ??
          "ignore") as TrailingSlashMode;

        // `output: "static"` is the app declaring it ships no server, and it is
        // taken at its word: route flags cannot detect it, because this adapter
        // sets `adapterFeatures.buildOutput: "server"` and Astro then reports
        // EVERY route as `isPrerendered: false` (see buildOutputFromHookData),
        // including the `/_image` endpoint it injects. So the route-derived signal
        // below is always true, and a static app was handed a compute plus an
        // image-optimization route it can never request.
        //
        // This does NOT feed `buildMode`: that describes the dist layout, which
        // is the server layout either way, and overriding it skips the
        // `dist/client/` copy that carries every `public/` file.
        const declaresStaticOutput = astroConfig.output === "static";
        // Where Astro mounts its image endpoint; an app may move it.
        const imageEndpointRoute: string =
          astroConfig.image?.endpoint?.route ?? "/_image";

        // Determine SSR presence from structured route data
        const hasSSR =
          routes.length > 0 ? routes.some((r: any) => !r.isPrerendered) : true; // assume SSR if no route info available

        // ─── Build the AstroBuildOutput from hook data ────────────────────────
        // This transforms Astro's structured route data into the
        // AstroBuildOutput format consumed by the processing modules.
        const fullDistDir = fileURLToPath(astroConfig.outDir);
        const preliminaryBuildOutput = buildOutputFromHookData(
          routes,
          fullDistDir,
          basePath,
          trailingSlash,
          hasSSR,
          serverEntryUrl,
          astroVersion,
        );

        // `output: "static"` alone is NOT enough to drop the compute: Astro 5 lets
        // an otherwise-static app opt individual pages into on-demand rendering
        // with `export const prerender = false`, and those pages need a server.
        // Verified: gating on the config alone shipped no compute AND no route for
        // such a page, so it 404'd silently.
        //
        // The image endpoint never counts (a static build resolves images at build
        // time), and neither does a dynamic template that `getStaticPaths` already
        // prerendered — that is registered defensively for every static app with a
        // dynamic route.
        // The image endpoint is discounted ONLY when Amplify's optimizer serves it.
        // An app that kept its own image service or endpoint owns that route, and it
        // is a real runtime route: discounting it unconditionally left an
        // `output: "static"` app with a custom image endpoint with NO compute at
        // all, so every generated image URL 404'd.
        const optimizerOwnsImageEndpoint = amplifyServesImages(astroConfig);
        const onDemandRoutes = Object.entries(preliminaryBuildOutput.ssrRoutes)
          .filter(
            ([routePath]) =>
              !(optimizerOwnsImageEndpoint && routePath === imageEndpointRoute),
          )
          .filter(([, info]) => info.prerenderedFallback !== true);
        const isStaticOutput =
          declaresStaticOutput && onDemandRoutes.length === 0;
        if (declaresStaticOutput && !isStaticOutput) {
          log(
            `output: "static" with ${onDemandRoutes.length} on-demand route(s) ` +
              `(${onDemandRoutes.map(([p]) => p).join(", ")}) — keeping a compute ` +
              "so those routes still render.",
          );
        }
        const buildOutput: AstroBuildOutput = {
          ...preliminaryBuildOutput,
          staticOutput: isStaticOutput,
        };

        // ─── Stage 1: Process static assets ──────────────────────────────────
        log("Processing static assets...");
        const staticOutputDir = path.join(amplifyDir, "static");
        const processor = new StaticAssetProcessor(
          fullDistDir,
          staticOutputDir,
          basePath,
        );
        await processor.processAssets(buildOutput);
        validateStaticAssetSizes(staticOutputDir);

        // ─── Stage 2: Generate compute functions ─────────────────────────────
        // Skipped entirely for `output: "static"`: the manifest declares no
        // compute, so bundling a server would ship dead code (and a Lambda) for
        // an app that asked for neither.
        if (isStaticOutput) {
          log(
            "Static output — no compute bundle: the app declares output: " +
              '"static", so it deploys as a static site with no server.',
          );
        } else {
          log("Generating compute bundle...");
          const generator = new ComputeGenerator(
            projectRoot,
            amplifyDir,
            computeName,
          );
          await generator.generateCompute(buildOutput);

          const computeDir = path.join(amplifyDir, "compute", computeName);
          validateComputeBundleSize(computeDir);
        }

        // ─── Stage 3: Build the middleware compute (edge mode only) ──────────
        // Astro reports the app's middleware module through `astro:build:ssr` only in
        // edge mode, and the render's copy of it is stubbed out below — so when it is
        // present it MUST be bundled and declared, and a failure to do so fails the
        // build rather than deploying an app whose middleware silently never runs.
        //
        // In classic mode there is no entry point and nothing to do here: middleware
        // is inside the server bundle, where Astro runs it at build time for
        // prerendered pages and per request for on-demand ones.
        //
        // A static build is the exception either way: with no compute at all there is
        // nothing to run middleware in, and Astro already applied it at build time to
        // every page it prerendered.
        // Edge mode only — Astro reports no entry point in classic mode, where
        // middleware lives inside the server bundle. A static app is INCLUDED: it has
        // no render compute, but opting into edge middleware is asking for exactly the
        // request-time interception its prerendered pages otherwise cannot have.
        const hasMiddleware = middlewareEntryUrl !== undefined;
        if (hasMiddleware) {
          const { bundleMiddleware, stripServerMiddleware } =
            await import("./adapter/compute_generator.js");
          const { generateLocalsKey, LOCALS_KEY_FILE } =
            await import("./runtime/astro-middleware.js");
          log(
            "Middleware detected — bundling it as its own compute, consulted for " +
              (middlewareMatch === "all"
                ? "every request (assets and optimized images included)"
                : "the app's routes only (assets and optimized images skipped)"),
          );
          await bundleMiddleware(
            fileURLToPath(middlewareEntryUrl as URL),
            amplifyDir,
            {
              locales: astroConfig.i18n?.locales,
              defaultLocale: astroConfig.i18n?.defaultLocale,
              trailingSlash: astroConfig.trailingSlash,
              buildFormat: astroConfig.build?.format,
              // Middleware runs outside the render, where there is no route table, so
              // `context.params`, `routePattern` and `isPrerendered` would all be empty
              // — `/blog/[slug]` would see no `slug`. Astro reports every route here,
              // so they travel with it.
              routes: middlewareRouteTable(routes, basePath),
            },
          );
          validateComputeBundleSize(
            path.join(amplifyDir, "compute", "middleware"),
          );

          // Astro keeps the middleware wired into the server bundle in edge mode too,
          // so without this the render runs it a second time per request. Only after
          // bundleMiddleware(), which reads the real module from dist/.
          if (!isStaticOutput) {
            await stripServerMiddleware(
              fileURLToPath(middlewareEntryUrl as URL),
              path.join(projectRoot, "dist", "server"),
              path.join(amplifyDir, "compute", computeName),
            );
          }

          // `Astro.locals` crosses from the middleware compute to the render as a
          // request header, and a client can send request headers — so the payload is
          // signed with a key generated for THIS build and shared only between the
          // two bundles. A key per build, rather than a long-lived secret, keeps a
          // leaked artifact from being useful against later deployments.
          const localsKey = generateLocalsKey();
          // The render compute only exists when the app ships one: a static app with
          // edge middleware has the middleware compute and nothing else, and writing
          // into a directory that was never generated fails the build.
          const keyedComputes = isStaticOutput
            ? ["middleware"]
            : [computeName, "middleware"];
          for (const compute of keyedComputes) {
            await nodefs.writeFile(
              path.join(amplifyDir, "compute", compute, LOCALS_KEY_FILE),
              localsKey,
              "utf-8",
            );
          }
        }
        // Classic mode cannot be widened the way edge mode can: middleware lives in the
        // render, and a prerendered page or an asset is answered by the router without
        // invoking any compute, so nothing can intercept it. Astro applies middleware to
        // prerendered pages at BUILD time, which is not the same as protecting them —
        // an app whose middleware does authorization is the case that matters, and it
        // has no way to know this from the outside.
        if (
          middlewareMode === "classic" &&
          middlewareEntryUrl === undefined &&
          hasAppMiddleware(projectRoot) &&
          Object.keys(preliminaryBuildOutput.pages).length > 0
        ) {
          log(
            'Middleware detected with middlewareMode: "classic" — it runs inside the ' +
              "render, so it applies to prerendered pages at build time only and never " +
              "to static assets. If it does authorization, those requests are not " +
              'protected at request time; middlewareMode: "edge" runs it ahead of ' +
              "routing, before the cache, for every request.",
          );
        }

        if (hasMiddleware && isStaticOutput) {
          log(
            'output: "static" with middlewareMode: "edge" — no server is deployed for ' +
              "the app, and one compute is, to run middleware ahead of the static " +
              "output. Drop the mode to keep the deployment server-free.",
          );
        }

        // ─── Stage 4: Gather redirect rules ─────────────────────────────────
        // Extract redirects from Astro's structured route data
        const redirectRulesFromHooks = extractRedirectRules(routes);

        // Supplement with filesystem-based redirect discovery: parseRedirects()
        // reads the serialized manifest in entry.mjs and _redirects files to
        // catch any redirects that Astro's hooks don't expose.
        const redirectRulesFromFilesystem = parseRedirects(fullDistDir);

        // Merge: use hook-derived rules first, then add any filesystem-discovered
        // rules whose source pattern isn't already covered.
        const hookSources = new Set(
          redirectRulesFromHooks.map((r) => r.source),
        );
        const redirectRules = [
          ...redirectRulesFromHooks,
          ...redirectRulesFromFilesystem.filter(
            (r) => !hookSources.has(r.source),
          ),
        ];

        // ─── Stage 5: Detect error pages ────────────────────────────────────
        // Scan for 404.html/500.html on disk via detectErrorPages(), since
        // Astro's pages[] array from the hook doesn't provide statusCode
        // metadata.
        const errorPages = detectErrorPages(fullDistDir);

        // ─── Stage 6: Generate and write manifest ────────────────────────────
        log("Generating deployment manifest...");
        // Only claim the image endpoint when the Amplify image service is the one
        // generating image URLs. An app that kept its own service owns that path,
        // and pointing it at the optimizer would either hijack it or leave a
        // route nothing requests.
        // A static build routes nothing to the optimizer (every image is
        // transformed at build time), so advertising settings for it would
        // describe a primitive this deployment never uses.
        const imageSettings =
          amplifyServesImages(astroConfig) && !isStaticOutput
            ? extractImageSettings(astroConfig)
            : undefined;
        const manifestGenerator = new ManifestGenerator(computeName);

        const manifest = manifestGenerator.generate(
          buildOutput,
          errorPages,
          redirectRules,
          [], // rewrite rules — Astro doesn't expose these via hooks
          trailingSlash,
          hasMiddleware,
          basePath,
          imageSettings,
          // The route Astro actually mounts its image endpoint on. An app may
          // move it with `image.endpoint.route`, and the Amplify image service
          // emits URLs for whatever it is, so the optimizer route has to follow.
          // Hardcoding /_image sent those requests to the compute instead.
          imageEndpointRoute,
          middlewareMatch,
        );

        // Validate manifest (dynamic import to avoid JSON assertion issues
        // when Vite evaluates astro.config.mjs at config time)
        let validateHostingManifest: ((m: unknown) => void) | undefined;
        try {
          ({ validateHostingManifest } =
            await import("@aws-amplifygen3/deployment-manifest"));
        } catch (e: any) {
          if (e?.code !== "ERR_IMPORT_ATTRIBUTE_MISSING") throw e;
          log(
            "Warning: manifest validation skipped (JSON import assertion not supported)",
          );
        }
        if (validateHostingManifest) {
          validateHostingManifest(manifest);
        }

        await nodefs.writeFile(
          path.join(amplifyDir, "deployment-manifest.json"),
          JSON.stringify(manifest, null, 2),
          "utf-8",
        );

        const { validateFilepaths, assertValidFilepaths } =
          await import("./filepath-validator.js");
        assertValidFilepaths(
          validateFilepaths(amplifyDir, manifest),
          LOG_PREFIX,
          amplifyDir,
        );

        log(`Output directory ready at ${amplifyDir}`);
      },
    },
  };
}

export default amplifyAdapter;

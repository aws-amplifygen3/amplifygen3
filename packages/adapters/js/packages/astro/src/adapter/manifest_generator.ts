import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import { AstroBuildOutput, TrailingSlashMode } from "../types/astro_types.js";
export type { TrailingSlashMode } from "../types/astro_types.js";
import {
  ErrorPageInfo,
  AstroRedirectRule,
  AstroRewriteRule,
} from "./astro_build_analyzer.js";
import { supportsTrailingSlashRedirect } from "./astro_version.js";
import { isStaticBuildOutput } from "./build_output.js";
import {
  basedIndexPattern,
  escapeRegexLiteral,
  prependBasePath,
  underBase,
} from "./base_path.js";
export { prependBasePath } from "./base_path.js";
import type {
  HostingManifest,
  ImageSettings,
  RouteConfiguration,
  RouteTarget,
  StaticRouteTarget,
  ComputeRouteTarget,
  RedirectRouteTarget,
  ManagedCompute,
  LogicStatement,
  MiddlewareSection,
  MatcherStatement,
  MatcherCondition,
} from "@aws-amplifygen3/deployment-manifest";

/**
 * Validates a regex pattern against the Rust fancy-regex engine used by the
 * Amplify data-plane at runtime. Throws with the pattern and reason on failure.
 */
export function validateRouteRegex(source: string): void {
  assertValidRegex(source);
}

const VALID_DIRECTIVES =
  /^(public|private|no-cache|no-store|must-revalidate|immutable|max-age=\d+|s-maxage=\d+|stale-while-revalidate=\d+)$/;

/**
 * Validates that a cache-control value contains only valid directives.
 * Throws with the invalid directive and route source on failure.
 */
export function validateCacheControl(value: string, routeSource: string): void {
  if (!value || !value.trim()) {
    throw new Error(`Empty cache-control value for route "${routeSource}"`);
  }
  const directives = value.split(",").map((d) => d.trim());
  for (const directive of directives) {
    if (!VALID_DIRECTIVES.test(directive)) {
      throw new Error(
        `Invalid cache-control directive "${directive}" in value "${value}" for route "${routeSource}"`,
      );
    }
  }
}

/**
 * Generates RouteConfiguration entries for detected error pages.
 * Each error page gets a route with:
 * - source: regex matching the error page filename (dots escaped)
 * - target: static (serve the pre-rendered error page)
 * - statusCode: the HTTP status code (404 or 500)
 * - fallback: compute (fall back to SSR if static file missing)
 */
export function generateErrorPageRoutes(
  errorPages: ErrorPageInfo[],
  computeName: string,
  basePath: string = "",
  isStaticBuild: boolean = false,
): RouteConfiguration[] {
  const routes: RouteConfiguration[] = [];
  for (const errorPage of errorPages) {
    const escapedFilename = escapeRegExp(errorPage.destFilename);
    const source = prependBasePath(basePath, `^/${escapedFilename}$`);
    validateRouteRegex(source);
    routes.push({
      source,
      target: { kind: "static" },
      statusCode: errorPage.statusCode,
      // A static build has no compute, so the pre-rendered page is the only
      // answer; referencing one would fail manifest validation.
      fallback: isStaticBuild
        ? { kind: "static" }
        : { kind: "compute", computeName },
    });
  }
  return routes;
}

/**
 * Converts a simple path pattern (like `/old-page`) to a regex pattern (like `^/old-page$`).
 * For patterns that already contain Astro dynamic segments ([param], [...rest], [[optional]]),
 * delegates to ManifestGenerator.convertRoutePattern via a temporary instance.
 * For simple static paths, escapes regex special characters and adds anchors.
 */
function convertRoutePatternStandalone(source: string): string {
  // If the source is already a regex (starts with ^), pass it through as-is.
  // This happens when redirect rules are derived from patternRegex.source
  // in the build-time integration path.
  if (source.startsWith("^")) {
    return source;
  }
  // If the source contains Astro dynamic segments, use the full converter
  if (/\[/.test(source)) {
    const gen = new ManifestGenerator("default");
    return gen.convertRoutePattern(source);
  }
  // Simple static path: escape regex special chars and add anchors
  const escaped = source.replace(/[.+*?^${}()|[\]\\]/g, "\\$&");
  return `^${escaped}$`;
}

/**
 * Transforms an Astro redirect rule into a RouteConfiguration.
 * Produces a redirect target with the given status code and destination URI.
 */
export function transformRedirectRule(
  rule: AstroRedirectRule,
  basePath: string = "",
): RouteConfiguration {
  const source = prependBasePath(
    basePath,
    convertRoutePatternStandalone(rule.source),
  );
  validateRouteRegex(source);
  return {
    source,
    target: {
      kind: "redirect",
      statusCode: rule.statusCode,
      targetUri: resolveRedirectDestination(rule),
    },
    fallback: { kind: "static" },
  };
}

/**
 * Rewrites Astro param references in a redirect destination into the `$N`
 * capture references the manifest's redirect target understands.
 *
 * Astro lets a dynamic redirect forward its params —
 * `redirects: { "/legacy/[...slug]": "/archive/[...slug]" }` — and its compiled
 * source regex emits one capture group per param, in path order. So `[slug]`,
 * `[...slug]` and `[[...slug]]` in the destination become `$N`, where N is the
 * param's 1-based position in `rule.params`.
 *
 * A destination naming a param the source does not declare is left as written:
 * there is no capture group to reference.
 */
function resolveRedirectDestination(rule: AstroRedirectRule): string {
  const params = rule.params ?? [];
  if (params.length === 0 || !rule.destination.includes("[")) {
    return rule.destination;
  }
  return rule.destination.replace(
    /\[\[?(\.\.\.)?([^\]]+?)\]\]?/g,
    (whole, spread: string | undefined, name: string) => {
      const paramName = `${spread ?? ""}${name}`;
      const index = params.indexOf(paramName);
      return index === -1 ? whole : `$${index + 1}`;
    },
  );
}

/**
 * Transforms an Astro rewrite rule into a RouteConfiguration.
 * Produces a compute target that routes the request to the Astro server.
 * The rewrite destination is resolved at runtime by the server, not encoded in the route.
 */
export function transformRewriteRule(
  rule: AstroRewriteRule,
  computeName: string,
  basePath: string = "",
): RouteConfiguration {
  const source = prependBasePath(
    basePath,
    convertRoutePatternStandalone(rule.source),
  );
  validateRouteRegex(source);
  return {
    source,
    target: { kind: "compute", computeName },
    fallback: { kind: "static" },
  };
}

/**
 * Adjusts a base regex pattern to enforce trailing slash behavior.
 * - "always": require trailing slash at end of path
 * - "never": no trailing slash (keep base regex as-is)
 * - "ignore": optional trailing slash
 */
export function toTrailingSlashRegex(
  baseRegex: string,
  mode: TrailingSlashMode,
): string {
  switch (mode) {
    case "always":
      // Require trailing slash: replace $ anchor with \/$
      // Skip if the pattern already ends with a slash (e.g. ^/$)
      if (/\/\$$/.test(baseRegex)) return baseRegex;
      return baseRegex.replace(/\$$/, "") + "\\/$";
    case "never":
      // Disallow trailing slash: keep base regex as-is (no trailing slash)
      return baseRegex;
    case "ignore":
      // Accept both: ensure optional trailing slash group before $
      // Skip if the pattern already ends with a slash (e.g. ^/$) — it inherently matches
      if (/\/\$$/.test(baseRegex)) return baseRegex;
      return baseRegex.replace(/\$$/, "(?:\\/)?$");
  }
}

/**
 * Creates a 308 slash normalization redirect for a given route path.
 * - "always": redirect from no-slash to with-slash
 * - "never": redirect from with-slash to without-slash
 * - "ignore": return undefined (no redirect needed)
 */
export function createSlashRedirect(
  routePath: string,
  mode: TrailingSlashMode,
  basePath: string = "",
): RouteConfiguration | undefined {
  if (mode === "ignore") return undefined;
  // Root path "/" is inherently slash-terminated; no redirect needed
  if (routePath === "/") return undefined;
  const escaped = routePath.replace(/[.+*?^${}()|[\]\\]/g, "\\$&");
  if (mode === "always") {
    // Match WITHOUT trailing slash → redirect to WITH trailing slash
    const source = prependBasePath(basePath, `^${escaped}$`);
    validateRouteRegex(source);
    return {
      source,
      target: {
        kind: "redirect",
        statusCode: 308,
        targetUri: `${basePath}${routePath}/`,
      },
      fallback: { kind: "static" },
    };
  }
  // mode === "never": Match WITH trailing slash → redirect to WITHOUT
  const source = prependBasePath(basePath, `^${escaped}\\/$`);
  validateRouteRegex(source);
  return {
    source,
    target: {
      kind: "redirect",
      statusCode: 308,
      targetUri: `${basePath}${routePath}`,
    },
    fallback: { kind: "static" },
  };
}

/**
 * Validates that a regex pattern compiles with Rust's fancy-regex engine
 * (the same engine used by the Amplify data-plane at runtime) and returns it.
 * Throws with the pattern and reason on failure.
 */
export function toFancyRegex(pattern: string): string {
  assertValidRegex(pattern);
  return pattern;
}

const MIDDLEWARE_COMPUTE_NAME = "middleware";

/**
 * Astro's DEFAULT image endpoint route.
 *
 * Only a default: an app may set `image.endpoint.route`, and the Amplify image
 * service emits URLs for whatever route is configured (it reads
 * `imageConfig.endpoint.route`). The optimizer route and the compute-route skip
 * must follow the SAME route, or requests land on the configured endpoint while
 * the optimizer sits on `/_image` — images then get optimized inside the compute
 * instead of by the optimizer, if at all.
 */
const DEFAULT_IMAGE_ENDPOINT_ROUTE = "/_image";

/**
 * Any path whose last segment looks like a file. The fallback proxy for "a static file
 * answers this", used when the emitted files are unknown or too many to name.
 */
const FILE_SHAPED_EXCLUSION = "(?!.*\\.[^/]*$)";

/**
 * How much pattern the named-files exclusion may spend.
 *
 * The manifest travels to the router as deployment config, and the pattern is evaluated
 * per request, so an app with thousands of `public/` files cannot have all of them
 * spelled out. Past this, coverage falls back to shape — the same trade every app used
 * to get — and the build says so rather than narrowing quietly.
 */
const MAX_STATIC_FILE_EXCLUSION_CHARS = 8000;

/**
 * A lookahead excluding the paths static files answer.
 *
 * Prefers naming them, because that is the only way to tell `/logo.png` (a file) from
 * `/legacy/feed.xml` (a URL a middleware may want to rewrite). Falls back to shape when
 * the caller has no view of the output tree, or when naming them would cost more pattern
 * than the budget allows.
 */
function staticFileExclusion(
  staticFilePaths: string[] | undefined,
  escapedBase: string,
): string {
  if (staticFilePaths === undefined) return FILE_SHAPED_EXCLUSION;
  if (staticFilePaths.length === 0) return "";

  const alternatives = staticFilePaths
    .map((file) => `${escapedBase}${escapeRegexLiteral(file)}`)
    .join("|");
  const named = `(?!(?:${alternatives})$)`;
  if (named.length <= MAX_STATIC_FILE_EXCLUSION_CHARS) return named;

  console.warn(
    `[astro] ${staticFilePaths.length} static files is too many to name in the ` +
      "middleware matcher, so it skips paths that merely look like files. Unmatched " +
      "URLs ending in an extension will not reach middleware; " +
      'use `middlewareMatch: "all"` if they must.',
  );
  return FILE_SHAPED_EXCLUSION;
}

/**
 * Generates the middleware section for the hosting manifest.
 *
 * When a buildOutput is provided, generates per-route matchers for SSR routes
 * (using patternRegex from the Astro manifest when available), matching the
 * approach used by the opennext adapter with Next.js middleware-manifest.json.
 *
 * When no buildOutput is provided or no SSR routes exist, falls back to a
 * catch-all matcher.
 *
 * All generated patterns are validated against the fancy-regex engine.
 */
export function generateMiddlewareSection(
  hasMiddleware: boolean,
  buildOutput?: AstroBuildOutput,
  optimizerImageRoute?: string,
  match: "all" | "routes" = "all",
): MiddlewareSection | undefined {
  if (!hasMiddleware) return undefined;

  // Every source is base-prefixed, because a request arrives at the DEPLOYED path.
  // Astro's own patterns are base-less — the manifest's routes prepend it the same way
  // — so a based app matched none of these and its middleware silently stopped running.
  const basePath = buildOutput?.basePath ?? "";

  // `"all"` needs no route analysis: one matcher, every request the app owns. It is the
  // default because running middleware ahead of routing is the whole point of edge mode,
  // and because authorization only holds if it also covers assets and optimized images —
  // `preCache` runs before the cache, so this is the only place a private image can be
  // kept out of a cached public response.
  //
  // "Every request" still stops at the app's `base`. A based app owns `/docs` and
  // everything under it, and nothing else: the manifest routes no other path to it, so
  // claiming `/` or `/favicon.ico` here would hand paths the app cannot serve to its
  // middleware, where an auth rule would answer 401 or redirect for URLs that belong to
  // whatever else the domain hosts.
  if (match === "all") {
    return {
      preCache: {
        computeName: MIDDLEWARE_COMPUTE_NAME,
        includeBody: true,
        matcher: [
          {
            source: toFancyRegex(
              basePath ? `^${underBase(basePath)}` : "^/.*$",
            ),
          },
        ],
      },
    };
  }

  const matchers: MatcherStatement[] = [];
  const add = (routePath: string, source: string): void => {
    const prefixed = toFancyRegex(
      // The index of a based app answers the bare base as well as `/docs/`, and the
      // base-prefixed `^/docs\/$` matches only the latter.
      routePath === "/" && basePath
        ? basedIndexPattern(basePath)
        : prependBasePath(basePath, source),
    );
    if (!matchers.some((m) => m.source === prefixed)) {
      matchers.push({ source: prefixed });
    }
  };

  // Every route the app declares, on-demand and prerendered alike: naming them makes
  // the app's own URLs match regardless of shape, including endpoints whose paths look
  // like files (`/feed.xml`, `/api/data.json`) that the catch-all below excludes.
  //
  // The image endpoint is the exception when the OPTIMIZER owns it: those requests are
  // answered without a compute, so classic mode never shows them to middleware, and
  // intercepting them here would make an auth middleware redirect every optimized
  // image. An app that kept its own image endpoint owns that route like any other.
  if (buildOutput) {
    for (const [routePath, routeInfo] of Object.entries(
      buildOutput.ssrRoutes,
    )) {
      if (routePath === optimizerImageRoute) continue;
      add(
        routePath,
        routeInfo.patternRegex
          ? routeInfo.patternRegex
          : routePath === "/*"
            ? "^/.*$"
            : new ManifestGenerator("default").convertRoutePattern(routePath),
      );
    }
    for (const routePath of Object.keys(buildOutput.pages)) {
      if (routePath === optimizerImageRoute) continue;
      add(
        routePath,
        new ManifestGenerator("default").convertRoutePattern(routePath),
      );
    }
  }

  // A catch-all so middleware still sees paths no route claims — Astro runs it "for
  // all on-demand rendered pages, even when a matching route cannot be found", which
  // is what makes a middleware redirect or rewrite of an unknown URL work at all.
  //
  // It excludes what classic mode never shows middleware either, because a static file
  // answers it without invoking a compute:
  //
  //   - `_astro/*`, the hashed immutable build output;
  //   - the image endpoint when the optimizer answers it, per the note above;
  //   - every OTHER file the build emitted — `public/` assets and prerendered endpoint
  //     output — named exactly, from the output tree.
  //
  // Without that, every JS, CSS and image fetch pays a compute hop, and an app whose
  // middleware redirects unauthenticated traffic would answer its own stylesheet with
  // a 302.
  //
  // Naming the files rather than excluding anything file-SHAPED is what makes a path no
  // file answers reach middleware even when it looks like one: `/legacy/feed.xml` is a
  // rewrite or redirect a middleware is entitled to make, and in classic mode it gets
  // the chance — the static lookup misses and the request falls through to the render.
  // A shape rule cannot tell that from `/logo.png` and silently dropped both.
  //
  // The tail bounds it to the app: "a path no route claims" means one under the app's
  // own `base`, so a based app's middleware is not handed `/` or another mount point's
  // URLs to rewrite.
  const escapedBase = escapeRegexLiteral(basePath);
  const exclusions = [`(?!${escapedBase}/_astro/)`];
  if (optimizerImageRoute !== undefined) {
    exclusions.push(
      `(?!${escapedBase}${escapeRegexLiteral(optimizerImageRoute)}(?:\\/)?$)`,
    );
  }
  exclusions.push(
    staticFileExclusion(buildOutput?.staticFilePaths, escapedBase),
  );
  const catchAll = toFancyRegex(
    `^${exclusions.join("")}${basePath ? underBase(basePath) : ".*$"}`,
  );
  if (!matchers.some((m) => m.source === catchAll)) {
    matchers.push({ source: catchAll });
  }

  return {
    preCache: {
      computeName: MIDDLEWARE_COMPUTE_NAME,
      // The router sends the request body to middleware, as it does for the Next
      // adapters. Astro middleware may read `context.request.json()` — auth on a
      // POST, webhook verification — and in classic mode it can; withholding the
      // body here made the same code see an empty request in edge mode only.
      includeBody: true,
      matcher: matchers as [MatcherStatement, ...MatcherStatement[]],
    },
  };
}

/**
 * ManifestGenerator creates hosting-manifest.json configuration
 * for Amplify deployment infrastructure.
 */
export class ManifestGenerator {
  private computeName: string;

  constructor(computeName: string) {
    this.computeName = computeName;
  }

  /**
   * Generate hosting manifest from Astro build output
   */
  generate(
    buildOutput: AstroBuildOutput,
    errorPages: ErrorPageInfo[] = [],
    redirectRules: AstroRedirectRule[] = [],
    rewriteRules: AstroRewriteRule[] = [],
    trailingSlash: TrailingSlashMode = "ignore",
    hasMiddleware: boolean = false,
    basePath: string = "",
    imageSettings?: ImageSettings,
    imageEndpointRoute: string = DEFAULT_IMAGE_ENDPOINT_ROUTE,
    middlewareMatch: "all" | "routes" = "all",
  ): HostingManifest {
    try {
      const routes = this.generateRoutes(
        buildOutput,
        errorPages,
        redirectRules,
        rewriteRules,
        trailingSlash,
        basePath,
        imageSettings,
        imageEndpointRoute,
        hasMiddleware,
      );
      // `hasMiddleware` means the build produced a middleware compute, which only
      // happens in edge mode — so it is honoured even for a static build. An app that
      // declared `output: "static"` AND asked for edge middleware wants request-time
      // interception on prerendered pages, and that is the whole point of the mode:
      // no render compute, one middleware compute, every route still static.
      //
      // `generateCompute` declares that same compute below, so the section can never
      // point at one that does not exist.
      const middlewareRuns = hasMiddleware;
      const compute = this.generateCompute(buildOutput, middlewareRuns);
      const middleware = generateMiddlewareSection(
        middlewareRuns,
        buildOutput,
        // Only when the optimizer answers the image endpoint; an app that kept its own
        // endpoint owns that route, and middleware should see it.
        Boolean(imageSettings) && !isStaticBuildOutput(buildOutput)
          ? imageEndpointRoute
          : undefined,
        middlewareMatch,
      );

      const manifest: HostingManifest = {
        version: 1,
        routes,
        compute,
        staticAssets: "static",
        ...(imageSettings && { imageSettings }),
      };

      if (middleware) {
        manifest.middleware = middleware;
      }

      return manifest;
    } catch (error) {
      throw new Error(
        `Failed to generate hosting manifest: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Generate route configurations for all pages and assets.
   *
   * Routes are assembled into explicit category arrays and concatenated
   * in evaluation order (first match wins):
   *   1. Static asset routes (/_astro/*) — immutable cache
   *   2. Redirect rules (HTTP redirects from _redirects + config)
   *   3. Content routes (trailing slash redirects paired with content)
   *   4. SSR/compute routes (dynamic routes handled by Astro server)
   *   5. Error page routes (404.html, 500.html with statusCode)
   *   6. Catch-all fallback (^/.*$)
   *
   * Catch-all is always last. Relative order within each category is preserved.
   */
  private generateRoutes(
    buildOutput: AstroBuildOutput,
    errorPages: ErrorPageInfo[] = [],
    redirectRules: AstroRedirectRule[] = [],
    rewriteRules: AstroRewriteRule[] = [],
    trailingSlash: TrailingSlashMode = "ignore",
    basePath: string = "",
    imageSettings?: ImageSettings,
    imageEndpointRoute: string = DEFAULT_IMAGE_ENDPOINT_ROUTE,
    hasEdgeMiddleware: boolean = false,
  ): RouteConfiguration[] {
    // Category arrays — assembled separately, concatenated in order
    const staticAssetRoutes: RouteConfiguration[] = []; // 1. /_astro/*
    const imageOptRoutes: RouteConfiguration[] = []; // 2. Image optimization
    const redirectRoutes: RouteConfiguration[] = []; // 3. Redirect rules
    const contentRoutes: RouteConfiguration[] = []; // 4. Trailing slash redirects + content
    const ssrRoutes: RouteConfiguration[] = []; // 5. SSR/compute routes
    const errorPageRoutes: RouteConfiguration[] = []; // 6. Error pages
    const catchAllRoutes: RouteConfiguration[] = []; // 7. Catch-all

    try {
      // 1. Static asset route (/_astro/*) — only if _astro assets exist
      const hasAstroAssets = buildOutput.staticAssets.some((a) =>
        a.startsWith("_astro/"),
      );
      if (hasAstroAssets) {
        const astroRoute: RouteConfiguration = {
          source: prependBasePath(basePath, "^/_astro/.*$"),
          target: {
            kind: "static",
            cacheControl: "public, max-age=31536000, immutable",
          },
          fallback: {
            kind: "static",
          },
        };
        validateRouteRegex(astroRoute.source);
        validateCacheControl(
          (astroRoute.target as StaticRouteTarget).cacheControl!,
          astroRoute.source,
        );
        staticAssetRoutes.push(astroRoute);
      }

      // 1b. Built files that must beat any compute route to the same path:
      // `public/` assets an on-demand route also matches, and prerendered endpoint
      // output the compute cannot render.
      //
      // Astro resolves that conflict in favour of the asset — `App.match()`
      // returns undefined for anything in `manifest.assets` — so a compute route
      // for the same path reaches a server that refuses it and 404s. Verified on a
      // deployment: `public/feed/news.xml` against an on-demand
      // `/feed/[slug].xml` returned 404 until this route was emitted ahead of the
      // compute one.
      for (const assetPath of buildOutput.staticFirstPaths ?? []) {
        const source = prependBasePath(
          basePath,
          `^${escapeRegexLiteral(assetPath)}$`,
        );
        validateRouteRegex(source);
        staticAssetRoutes.push({
          source,
          target: { kind: "static" },
          fallback: { kind: "static" },
        });
      }

      // A static build ships no server: no compute, and no route may reference
      // one. `staticOutput` is the app's own `output: "static"` declaration;
      // `buildMode` is accepted too, for callers that only describe the layout.
      const isStaticBuild = isStaticBuildOutput(buildOutput);

      // 2. Image optimization route (if image service is configured and SSR is available)
      //
      // `imageSettings` is only present when the Amplify image service owns image
      // URLs (see extractImageSettings), so this route and the compute route for
      // the same endpoint are mutually exclusive — see the SSR loop below.
      // A static build never requests the endpoint: every image is transformed at
      // build time into a `_astro/*` asset.
      const servesImagesThroughOptimizer =
        Boolean(imageSettings) && !isStaticBuild;
      if (servesImagesThroughOptimizer) {
        // Both spellings, deliberately independent of the app's trailingSlash
        // mode. The image service always emits the unslashed `/_image?...`
        // (Astro does not slash its endpoint route the way Next repoints
        // `images.path` to `/_next/image/`), so anchoring on `\/$` — what
        // "always" would produce — would make every image request miss this
        // route and fall through to the catch-all. Accepting the slashed form
        // too keeps a redirected `/_image/` on the optimizer instead of the
        // compute.
        // The route is a literal pathname from user config, so its
        // metacharacters are escaped before it becomes a pattern: `/images/v2.0`
        // would otherwise match `/images/v2X0`, and `/img+opt` would either
        // overmatch or be rejected outright by the regex engine.
        const imageSource = prependBasePath(
          basePath,
          `^${escapeRegexLiteral(imageEndpointRoute)}(?:\\/)?$`,
        );
        validateRouteRegex(imageSource);
        imageOptRoutes.push({
          source: imageSource,
          target: { kind: "imageOptimization" },
          fallback: { kind: "compute", computeName: this.computeName },
        });
      }

      // 3. Redirect and rewrite rules — preserving relative order
      for (const rule of redirectRules) {
        redirectRoutes.push(transformRedirectRule(rule, basePath));
      }
      for (const rule of rewriteRules) {
        redirectRoutes.push(
          transformRewriteRule(rule, this.computeName, basePath),
        );
      }

      // 4. Content routes (static HTML pages with optional trailing slash redirects)
      for (const [routePath, pageInfo] of Object.entries(buildOutput.pages)) {
        if (pageInfo.isStatic) {
          try {
            const basePattern = this.convertRoutePattern(routePath);
            // Apply trailing slash regex adjustment to the pattern
            let pattern = prependBasePath(
              basePath,
              toTrailingSlashRegex(basePattern, trailingSlash),
            );

            // The index page of a based app answers BOTH `/docs` and `/docs/`.
            // `^/$` prefixed with the base yields `^/docs/$`, which leaves the
            // bare base matching nothing but the catch-all — and that pattern
            // (`^/docs/.*$`) requires a character after the slash, so `/docs`
            // reached no route at all.
            if (routePath === "/" && basePath) {
              pattern = basedIndexPattern(basePath);
            }

            // For static (non-parameterized) pages, emit slash redirect before content route
            if (!pageInfo.isDynamic) {
              const slashRedirect = createSlashRedirect(
                routePath,
                trailingSlash,
                basePath,
              );
              if (slashRedirect) {
                contentRoutes.push(slashRedirect);
              }
            }

            const route: RouteConfiguration = {
              source: pattern,
              target: {
                kind: "static",
                cacheControl: "public, max-age=3600",
              },
              fallback: {
                kind: "static",
              },
            };
            validateRouteRegex(route.source);
            validateCacheControl(
              (route.target as StaticRouteTarget).cacheControl!,
              route.source,
            );
            contentRoutes.push(route);
          } catch (error) {
            throw new Error(
              `Failed to generate route configuration for static page ${routePath}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }

      // 5. SSR/compute routes (only when this deployment has a compute)
      if (!isStaticBuild) {
        for (const [routePath, routeInfo] of Object.entries(
          buildOutput.ssrRoutes,
        )) {
          // Astro mounts its image endpoint as an SSR route. When the optimizer
          // serves that path, emitting it as a compute route too shadows the
          // optimizer for any spelling the image route does not match (notably
          // `/_image/`), sending images to the compute instead. Skipped only in
          // that case: an app running its own local image service keeps the
          // endpoint, since nothing else would answer it.
          if (servesImagesThroughOptimizer && routePath === imageEndpointRoute)
            continue;
          try {
            // Use the regex pattern from the Astro manifest when available
            const pattern = routeInfo.patternRegex
              ? routeInfo.patternRegex
              : this.convertRoutePattern(routePath);

            // Let Astro normalize SSR URLs with the original query and method.
            // A fixed manifest redirect loses the query before rendering.
            if (
              routeInfo.type === "page" &&
              routePath !== "/*" &&
              !routeInfo.isDynamic
            ) {
              const slashRedirect = createSlashRedirect(
                routePath,
                trailingSlash,
                basePath,
              );
              if (slashRedirect) {
                // Keep hosting redirects with pre-routing edge middleware,
                // and on versions without App normalization. Their existing
                // query-dropping behavior is unchanged.
                ssrRoutes.push(
                  !hasEdgeMiddleware &&
                    supportsTrailingSlashRedirect(buildOutput.astroVersion)
                    ? {
                        source: slashRedirect.source,
                        target: {
                          kind: "compute",
                          computeName: this.computeName,
                        },
                        fallback: {
                          kind: "compute",
                          computeName: this.computeName,
                        },
                      }
                    : slashRedirect,
                );
              }
            }

            const adjustedPattern = routeInfo.patternRegex
              ? prependBasePath(basePath, pattern)
              : prependBasePath(
                  basePath,
                  toTrailingSlashRegex(pattern, trailingSlash),
                );

            const route: RouteConfiguration = {
              source: adjustedPattern,
              target: {
                kind: "compute",
                computeName: this.computeName,
              },
              fallback: {
                kind: "compute",
                computeName: this.computeName,
              },
            };
            validateRouteRegex(route.source);
            ssrRoutes.push(route);
          } catch (error) {
            throw new Error(
              `Failed to generate route configuration for SSR route ${routePath}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }

      // 6. Error page routes
      errorPageRoutes.push(
        ...generateErrorPageRoutes(
          errorPages,
          this.computeName,
          basePath,
          isStaticBuild,
        ),
      );

      // 7. Catch-all fallback (always last)
      const catchAllRoute: RouteConfiguration = {
        source: prependBasePath(basePath, "^/.*$"),
        target: {
          kind: "static",
          cacheControl: "public, max-age=3600",
        },
        // A static build has no compute to fall back to; an unmatched path is a
        // static miss, which is what the error-page routes answer.
        fallback: isStaticBuild
          ? { kind: "static" }
          : {
              kind: "compute",
              computeName: this.computeName,
            },
      };
      validateRouteRegex(catchAllRoute.source);
      catchAllRoutes.push(catchAllRoute);

      // Concatenate in explicit evaluation order
      return [
        ...staticAssetRoutes,
        ...imageOptRoutes,
        ...redirectRoutes,
        ...contentRoutes,
        ...ssrRoutes,
        ...errorPageRoutes,
        ...catchAllRoutes,
      ];
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Failed to generate route configuration")
      ) {
        throw error;
      }
      throw new Error(
        `Failed to generate routes: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Generate compute metadata for SSR functions.
   *
   * A build with `buildMode: "static"` gets NO compute: `output: "static"` is the
   * app declaring it ships no server, and honouring that is the difference
   * between deploying a static site and provisioning a Lambda nobody asked for.
   * Every route that would otherwise point at compute drops to static in
   * `generateRoutes`, so an empty record leaves no dangling reference — and
   * `validateHostingManifest` rejects the manifest if one is missed.
   */
  private generateCompute(
    buildOutput: AstroBuildOutput,
    hasMiddleware: boolean = false,
  ): Record<string, ManagedCompute> {
    if (isStaticBuildOutput(buildOutput)) {
      // No server for the app, but edge middleware is a compute of its own: an
      // `output: "static"` app that opted into it gets that one and nothing else, so
      // its prerendered pages can still be intercepted at request time.
      return hasMiddleware
        ? {
            [MIDDLEWARE_COMPUTE_NAME]: {
              runtime: "NodeJs-24.x",
              directory: `compute/${MIDDLEWARE_COMPUTE_NAME}`,
              entrypoint: "index.js",
            },
          }
        : {};
    }

    const compute: Record<string, ManagedCompute> = {
      [this.computeName]: {
        runtime: "NodeJs-24.x",
        directory: `compute/${this.computeName}`,
        entrypoint: "index.js",
      },
    };

    if (hasMiddleware) {
      compute[MIDDLEWARE_COMPUTE_NAME] = {
        runtime: "NodeJs-24.x",
        directory: `compute/${MIDDLEWARE_COMPUTE_NAME}`,
        entrypoint: "index.js",
      };
    }

    return compute;
  }

  /**
   * Convert Astro route pattern to regex pattern
   * Handles [param], [...rest], and [[optional]] syntax
   */
  convertRoutePattern(routePath: string): string {
    try {
      // Validate input
      if (!routePath || typeof routePath !== "string") {
        throw new Error(`Invalid route pattern: must be a non-empty string`);
      }

      // Handle wildcard catch-all patterns like /* or /path/*
      if (routePath.endsWith("/*")) {
        const prefix = routePath.slice(0, -2); // Remove trailing /*
        const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return `^${escapedPrefix}/.*$`;
      }

      let pattern = routePath;

      // Validate that brackets are properly paired
      const openBrackets = (pattern.match(/\[/g) || []).length;
      const closeBrackets = (pattern.match(/\]/g) || []).length;
      if (openBrackets !== closeBrackets) {
        throw new Error(`Mismatched brackets in route pattern`);
      }

      // Validate bracket nesting (no nested brackets except [[...]] optional params)
      // Strip valid [[...]] patterns first, then check for remaining nested brackets
      const withoutOptional = pattern.replace(/\[\[[^\]]+\]\]/g, "");
      const invalidNesting = /\[(?:[^\[\]])*\[/.test(withoutOptional);
      if (invalidNesting) {
        throw new Error(`Invalid bracket nesting in route pattern`);
      }

      // Use placeholder tokens to prevent later replacements from corrupting
      // already-replaced regex groups (e.g. [param] matching [^/] inside groups)
      const OPTIONAL_TOKEN = "\x00OPT\x00";
      const REST_TOKEN = "\x00REST\x00";
      const PARAM_TOKEN = "\x00PARAM\x00";

      // Handle [[optional]] parameters - must be done first
      // Consume the preceding `/` so the optional group includes it: /[[opt]] -> (?:/([^/]+))?
      pattern = pattern.replace(/\/\[\[([^\]]+)\]\]/g, OPTIONAL_TOKEN);

      // Handle [...rest] parameters (rest/spread)
      // [...rest] -> (.*)
      pattern = pattern.replace(/\[\.\.\.([^\]]+)\]/g, REST_TOKEN);

      // Handle [param] parameters (single segment)
      // [param] -> ([^/]+)
      pattern = pattern.replace(/\[([^\]]+)\]/g, PARAM_TOKEN);

      // Now expand tokens to actual regex fragments (safe from further replacement)
      pattern = pattern.split(OPTIONAL_TOKEN).join("(?:/([^/]+))?");
      pattern = pattern.split(REST_TOKEN).join("(.*)");
      pattern = pattern.split(PARAM_TOKEN).join("([^/]+)");

      // Escape special regex characters in static segments
      // Do this after parameter replacement to avoid escaping our regex groups
      pattern = this.escapeRegexChars(pattern);

      // Add anchors
      pattern = `^${pattern}$`;

      // Validate the resulting regex
      try {
        new RegExp(pattern);
      } catch (regexError) {
        throw new Error(
          `Generated invalid regex pattern: ${regexError instanceof Error ? regexError.message : String(regexError)}`,
        );
      }

      return pattern;
    } catch (error) {
      throw new Error(
        `Failed to convert route ${routePath} to regex: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Escape special regex characters in static route segments
   * Preserves regex groups that were already created
   */
  private escapeRegexChars(pattern: string): string {
    // Characters that need escaping: . + * ? ^ $ { } ( ) | [ ] \
    // But we need to preserve our regex groups: ( ) [ ] ? * +
    // So we'll be selective about what we escape

    // Split by regex groups to preserve them
    const parts: string[] = [];
    let current = "";
    let inGroup = 0;

    for (let i = 0; i < pattern.length; i++) {
      const char = pattern[i];

      if (char === "(" && (i === 0 || pattern[i - 1] !== "\\")) {
        if (current && inGroup === 0) {
          parts.push(this.escapeStaticSegment(current));
          current = "";
        }
        current += char;
        inGroup++;
      } else if (char === ")" && (i === 0 || pattern[i - 1] !== "\\")) {
        current += char;
        inGroup--;
        if (inGroup === 0) {
          parts.push(current);
          current = "";
        }
      } else {
        current += char;
      }
    }

    if (current) {
      if (inGroup === 0) {
        parts.push(this.escapeStaticSegment(current));
      } else {
        parts.push(current);
      }
    }

    return parts.join("");
  }

  /**
   * Escape special regex characters in a static segment
   */
  private escapeStaticSegment(segment: string): string {
    return segment.replace(/[.+^${}|[\]\\]/g, "\\$&");
  }
}

/** `literal` escaped for use inside a RegExp source. */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

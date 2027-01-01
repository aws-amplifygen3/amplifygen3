import fs from "node:fs";
import path from "node:path";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { pathToRegexp } from "path-to-regexp";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import { hasUserCacheTags } from "./cache-tags.js";
import { replaceAnyCharClass } from "./route-regex.js";
import {
  localizeMiddlewareMatcherRegex,
  localizeOptionsFor,
  pickMiddlewareNextConfig,
  unlocalizedMatcherMessage,
} from "./runtime/i18n-middleware.js";
import {
  COOKIE_HEADER_KEY,
  anchorHeaderName,
  anchorHostValue,
  anchorKey,
  anchorValue,
  assignOnce,
  hasCookiePattern,
  missingCookiePattern,
  presenceOr,
} from "./condition-patterns.js";
import type {
  HostingManifest,
  ImageSettings,
  LogicStatement,
  ManagedCompute,
  MatcherCondition,
  MatcherStatement,
  MiddlewareSection,
  RouteCondition,
  RouteConfiguration,
} from "@aws-amplifygen3/deployment-manifest";
import type {
  AdapterOutputs,
  BuildContext,
  PrerenderOutput,
  Route,
  RouteHas,
  RoutesManifestHeader,
  RoutesManifestHeaderEntry,
  Routing,
  StaticFileOutput,
} from "./types.js";

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const PRERENDERED_CACHE_CONTROL = "public, max-age=3600";
const PUBLIC_ASSET_CACHE_CONTROL = "public, max-age=0, s-maxage=3600";
const MIDDLEWARE_COMPUTE_NAME = "middleware";
const NEXT_DATA_PATTERN = "^/_next/data/.*$";
const MANIFEST_LOG_PREFIX = "[nextjs]";

/**
 * Extensions the static origin maps back to each prerendered content type; the
 * first is appended when the route carries none of them. Feeds land as `.xml`,
 * so the origin serves them as `application/xml`, not `application/rss+xml`.
 */
const PRERENDER_EXTENSIONS: Record<string, string[]> = {
  "text/html": ["html"],
  // RSC payloads have always been written as <route>.rsc.html.
  "text/x-component": ["html"],
  "text/plain": ["txt"],
  "application/json": ["json"],
  "application/xml": ["xml"],
  "text/xml": ["xml"],
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/avif": ["avif"],
  "image/svg+xml": ["svg"],
  "image/x-icon": ["ico"],
  "image/vnd.microsoft.icon": ["ico"],
  "application/rss+xml": ["xml"],
  "application/atom+xml": ["xml"],
};

/**
 * Static-output filename for a prerender, or null when its content type has no
 * extension the static origin can label correctly, in which case the route
 * stays on the compute. The origin derives Content-Type from the extension,
 * so a prerendered `opengraph-image` route (image/png) must land as `.png`,
 * not `.html`. A prerender without a content-type header is a page.
 */
export function prerenderDestFilename(
  routePath: string,
  contentType?: string | string[],
): string | null {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType;
  const mime = raw?.split(";")[0].trim().toLowerCase();
  const exts = mime ? PRERENDER_EXTENSIONS[mime] : ["html"];
  if (!exts) return null;
  if (routePath === "/") return `index.${exts[0]}`;
  const rel = routePath.slice(1);
  if (rel === "index") return `index/index.${exts[0]}`;
  return exts.some((ext) => rel.endsWith(`.${ext}`))
    ? rel
    : `${rel}.${exts[0]}`;
}

export function generateHostingManifest(ctx: BuildContext): HostingManifest {
  const computeName = "default";
  const basePath: string = ctx.config.basePath ?? "";
  const trailingSlash: boolean = ctx.config.trailingSlash === true;
  const imageSettings = extractImageSettings(ctx.config);
  const middleware = generateMiddlewareSection(ctx.outputs, ctx.config);

  const routes: RouteConfiguration[] = [];

  // 1. Redirect rules from routing.beforeMiddleware
  for (const route of ctx.routing.beforeMiddleware) {
    if (route.status && route.status >= 300 && route.status < 400) {
      routes.push(
        isEdgeRedirect(route)
          ? transformRouteToRedirect(route)
          : transformRouteToCompute(route, computeName),
      );
    }
  }

  // 2. Headers rules. Non-terminal, so they come before the asset routes: a
  // broad rule such as /(.*) setting CSP must also reach static bundles and
  // optimized images, as it does in Next.
  for (const header of readRoutesManifestHeaders(ctx.distDir)) {
    if (isConditionalHeaderRule(header)) {
      console.warn(
        `${MANIFEST_LOG_PREFIX} Skipping headers() rule with a has/missing condition ` +
          `(source: ${header.source}); conditional headers() rules are not supported yet.`,
      );
      continue;
    }
    routes.push(transformHeaderRule(header));
  }

  // 3. Immutable static assets (_next/static). The route's own headers pin the
  // immutable Cache-Control, so a headers() Cache-Control cannot override it.
  routes.push({
    source: `^${basePath}/_next/static/.*$`,
    target: { kind: "static", cacheControl: IMMUTABLE_CACHE_CONTROL },
    headers: { "cache-control": IMMUTABLE_CACHE_CONTROL },
    fallback: { kind: "static" },
  });

  // 3b. Image optimization
  if (imageSettings) {
    routes.push({
      source: toTrailingSlashRegex(`^${basePath}/_next/image$`, trailingSlash),
      target: { kind: "imageOptimization" },
      fallback: { kind: "compute", computeName },
    });
  }

  // 2b. Draft mode. `draftMode().enable()` sets `__prerender_bypass=<id>`;
  // Next then renders instead of serving the prerender. The edge cache does not
  // key on cookies, so a cached prerender was served to draft requests. This
  // preCache route sends them to the compute before the cache is consulted.
  const previewModeId = readPreviewModeId(ctx.distDir);
  if (previewModeId) {
    routes.push({
      // Hashed assets and image optimization never vary with draft mode.
      source: `^${basePath}/(?!_next/(?:static|image)(?:/|$)).*$`,
      condition: {
        operationType: "Header",
        key: "cookie",
        value: `__prerender_bypass=${previewModeId}`,
        operation: "Contains",
      },
      lifecycle: "preCache",
      target: { kind: "compute", computeName },
      // No fallback: a request without the cookie must fall through to the
      // routes below, not be sent to a target of this route.
    });
  }

  // 4. BeforeFiles rewrites
  for (const route of ctx.routing.beforeFiles) {
    routes.push(transformRouteToCompute(route, computeName));
  }

  // 5. Prerendered pages (fully static, served from static assets)
  // Skip .rsc and .segments/ paths — they are static RSC payloads served
  // by the catch-all static route and don't need individual routing rules.
  //
  // `outputs.*.pathname` carry basePath (e.g. `/docs/faq`); normalize to
  // basePath-relative (`/faq`) so the `prependBasePath` / `${basePath}/...`
  // logic below adds it back exactly once (adding it to an already-prefixed
  // pathname would emit `^/docs/docs/faq` and a `/docs/docs/faq.html` targetUri
  // that no build ever writes). The prerender .html is materialized under the
  // same convention in processStaticAssets, so the two stay in sync.
  const staticPrerenders = ctx.outputs.prerenders.filter(
    (p) =>
      isFullyStaticPrerender(p, ctx.distDir) &&
      !isRscOrSegmentPath(p.pathname) &&
      prerenderDestFilename(
        stripBasePath(p.pathname, basePath),
        p.fallback?.initialHeaders?.["content-type"],
      ) !== null,
  );
  for (const prerender of staticPrerenders) {
    const routePath = stripBasePath(prerender.pathname, basePath);
    if (routePath.startsWith("/_")) continue;

    if (routePath !== "/") {
      routes.push(createSlashRedirect(routePath, basePath, trailingSlash));
    }

    const destPath = prerenderDestFilename(
      routePath,
      prerender.fallback?.initialHeaders?.["content-type"],
    ) as string;
    const baseRegex = toRegex(routePath);
    const prerenderSource = prependBasePath(
      basePath,
      toTrailingSlashRegex(baseRegex, trailingSlash),
    );

    routes.push({
      source: prerenderSource,
      methods: ["GET", "HEAD"],
      target: {
        kind: "rewrite",
        targetUri: `${basePath}/${destPath}`,
        cacheControl: PRERENDERED_CACHE_CONTROL,
      },
      fallback: { kind: "compute", computeName },
    });

    routes.push({
      source: prerenderSource,
      methods: ["POST"],
      target: { kind: "compute", computeName },
    });
  }

  // 5b. public/ files. Next serves public/ in the filesystem phase, so a public
  // file must win over dynamic routes, afterFiles rewrites, and fallback rewrites
  // — but not over redirects/beforeFiles.
  const routeOwnedUrlPaths = computeRouteOwnedUrlPaths(
    ctx.outputs,
    ctx.distDir,
    basePath,
  );
  for (const urlPath of collectPublicFileUrlPaths(
    path.join(ctx.projectDir, "public"),
  )) {
    if (routeOwnedUrlPaths.has(urlPath)) {
      continue;
    }
    routes.push({
      source: prependBasePath(basePath, `^${escapeRegExp(urlPath)}$`),
      methods: ["GET", "HEAD"],
      target: { kind: "static", cacheControl: PUBLIC_ASSET_CACHE_CONTROL },
      fallback: { kind: "static" },
    });
  }

  // 6. Dynamic routes from routing
  // basePath-relative, matching the stripped pathnames used in steps 7-8.
  const prerenderedPathnames = new Set(
    staticPrerenders.map((p) => stripBasePath(p.pathname, basePath)),
  );
  if (prerenderedPathnames.has("/")) {
    prerenderedPathnames.add("/index");
  }
  for (const route of ctx.routing.dynamicRoutes) {
    routes.push(transformRouteToCompute(route, computeName));
  }

  // 7. App pages & app routes (non-prerendered compute routes)
  // Skip .rsc/.segments paths (handled by dynamic route patterns or catch-all),
  // dynamic paths (already covered by step 6), and deduplicate. Pathnames are
  // normalized basePath-relative (see step 5).
  const emittedAppPagePaths = new Set<string>();
  for (const appPage of ctx.outputs.appPages) {
    const pathname = stripBasePath(
      appPage.pathname.replace(/\.rsc$/, ""),
      basePath,
    );
    if (pathname.startsWith("/_")) continue;
    if (isRscOrSegmentPath(pathname)) continue;
    if (pathname.includes("[")) continue;
    if (prerenderedPathnames.has(pathname)) continue;
    if (emittedAppPagePaths.has(pathname)) continue;
    emittedAppPagePaths.add(pathname);
    routes.push(createSlashRedirect(pathname, basePath, trailingSlash));
    routes.push(
      buildComputeRoute(pathname, basePath, trailingSlash, computeName),
    );
  }

  for (const appRoute of ctx.outputs.appRoutes) {
    const pathname = stripBasePath(appRoute.pathname, basePath);
    if (prerenderedPathnames.has(pathname)) continue;
    if (isRscOrSegmentPath(pathname)) continue;
    if (pathname.includes("[")) continue;
    routes.push(
      buildComputeRoute(pathname, basePath, trailingSlash, computeName),
    );
  }

  // 8. Pages router pages
  for (const page of ctx.outputs.pages) {
    const pathname = stripBasePath(page.pathname, basePath);
    if (prerenderedPathnames.has(pathname)) continue;
    if (pathname.startsWith("/_")) continue;
    routes.push(
      buildComputeRoute(pathname, basePath, trailingSlash, computeName),
    );
  }

  // 9. Pages API routes
  for (const apiRoute of ctx.outputs.pagesApi) {
    const pathname = stripBasePath(apiRoute.pathname, basePath);
    routes.push(
      buildComputeRoute(pathname, basePath, trailingSlash, computeName),
    );
  }

  // 10. AfterFiles rewrites
  for (const route of ctx.routing.afterFiles) {
    routes.push(transformRouteToCompute(route, computeName));
  }

  // 11. Fallback rewrites
  for (const route of ctx.routing.fallback) {
    routes.push(transformRouteToCompute(route, computeName));
  }

  // 11b. Prerendered files at their own URLs (see prerenderArtifactRoutes).
  routes.push(...prerenderArtifactRoutes(ctx, basePath, computeName));

  // 12. Catch-all fallback
  routes.push({
    source: "^/.*$",
    target: {
      kind: "static",
      cacheControl: PRERENDERED_CACHE_CONTROL,
    },
    fallback: { kind: "compute", computeName },
  });

  // Build compute entries
  const computeEntries: Record<string, ManagedCompute> = {
    [computeName]: {
      runtime: "NodeJs-24.x",
      directory: `compute/${computeName}`,
      entrypoint: "index.js",
    },
  };

  if (middleware) {
    computeEntries[MIDDLEWARE_COMPUTE_NAME] = {
      runtime: "NodeJs-24.x",
      directory: `compute/${MIDDLEWARE_COMPUTE_NAME}`,
      entrypoint: "index.js",
    };
  }

  return {
    version: 1,
    routes,
    compute: computeEntries,
    staticAssets: "static",
    ...(imageSettings && { imageSettings }),
    ...(middleware && { middleware }),
  };
}

/**
 * Manifest for an `output: "export"` app — a fully static site with no server.
 *
 * `next build` with `output: "export"` emits a complete static tree (HTML per
 * route, `_next/static`, 404.html); there is no compute, middleware, ISR, image
 * optimization (without a custom loader), or dynamic routing. So the manifest is
 * just: long-cache the immutable `_next/static` assets, and serve everything
 * else from static with no compute fallback. `compute` is an empty object (the
 * schema requires the key) and no route references compute.
 *
 * basePath is part of the served URL; the exported files are copied under
 * `static/<basePath>/`, so the static routes carry basePath in their source.
 */
export function generateStaticExportManifest(
  ctx: BuildContext,
): HostingManifest {
  const basePath: string = ctx.config.basePath ?? "";

  const routes: RouteConfiguration[] = [
    {
      source: `^${basePath}/_next/static/.*$`,
      target: {
        kind: "static",
        cacheControl: IMMUTABLE_CACHE_CONTROL,
      },
      fallback: { kind: "static" },
    },
    {
      source: "^/.*$",
      target: { kind: "static", cacheControl: PRERENDERED_CACHE_CONTROL },
      fallback: { kind: "static" },
    },
  ];

  return {
    version: 1,
    routes,
    compute: {},
    staticAssets: "static",
  };
}

/**
 * The set of literal (non-dynamic) URL pathnames that generated routes claim
 * ahead of the manifest's catch-all static rule — i.e. every pathname for which
 * a prerender/compute route matches before `static/<path>` could ever be served.
 *
 * `copyPublicAssets` uses this to skip `public/` files whose URL is already
 * owned by a route (e.g. `public/about` → `/about`, shadowed by the `/about`
 * page). Those files would be unreachable dead bytes in the deployed artifact
 * and would still count toward `validateStaticAssetSizes`.
 *
 * Mirrors the literal-pathname routes emitted by `generateHostingManifest`
 * (static prerenders, non-dynamic app pages/routes, pages, and pages API) using
 * the same predicates, so the two stay in sync. Deliberately excludes DYNAMIC
 * routes (`[param]`): matching them would require running their regexes against
 * every public file, and a false positive there would drop a genuinely
 * reachable asset — a worse failure than leaving a few shadowed bytes.
 *
 * `outputs` pathnames carry the basePath (e.g. `/docs/about` under
 * `basePath: "/docs"`). It is stripped here so the returned paths are
 * basePath-relative (`/about`), matching how `copyPublicAssets` keys public
 * assets (a `public/about` file is served at `<basePath>/about` but keyed
 * relative to `public/`). Stripping is a no-op when basePath is empty, so the
 * no-basePath case is unchanged. Stripping also lets the `startsWith("/_")`
 * internal-route filter work under basePath (`/docs/_not-found` → `/_not-found`).
 */
export function computeRouteOwnedUrlPaths(
  outputs: AdapterOutputs,
  distDir: string,
  basePath = "",
): Set<string> {
  const owned = new Set<string>();

  const claim = (rawPathname: string): void => {
    const pathname = stripBasePath(rawPathname, basePath);
    if (!pathname || pathname.startsWith("/_")) return;
    if (isRscOrSegmentPath(pathname)) return;
    if (pathname.includes("[")) return;
    owned.add(pathname);
  };

  for (const prerender of outputs.prerenders) {
    if (!isFullyStaticPrerender(prerender, distDir)) continue;
    claim(prerender.pathname);
  }
  for (const appPage of outputs.appPages) {
    claim(appPage.pathname.replace(/\.rsc$/, ""));
  }
  for (const appRoute of outputs.appRoutes) {
    claim(appRoute.pathname);
  }
  for (const page of outputs.pages) {
    claim(page.pathname);
  }
  for (const apiRoute of outputs.pagesApi) {
    claim(apiRoute.pathname);
  }

  return owned;
}

/**
 * Remove a leading basePath from a route pathname, yielding a basePath-relative
 * path. `<basePath>` itself (the root) becomes "/"; a path not under basePath is
 * returned unchanged (defensive — should not happen for real outputs).
 *
 * Next's adapter API reports `outputs.*.pathname` WITH basePath baked in (e.g.
 * `/docs/faq` under `basePath: "/docs"`), but Next's canonical routing
 * convention — and this manifest's route builders (`prependBasePath`), plus the
 * prerender materialization in `processStaticAssets` — treat pathnames as
 * basePath-relative and add basePath back exactly once. Normalizing to
 * basePath-relative here is what keeps a single source, a single prepend, and
 * the on-disk `.html` location all agreeing. Exported so `static-asset-processor`
 * strips identically; the two MUST use the same convention or a route's
 * targetUri will point at a file that was written elsewhere.
 */
export function stripBasePath(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return "/";
  if (pathname.startsWith(basePath + "/")) {
    return pathname.slice(basePath.length);
  }
  return pathname;
}

function collectPublicFileUrlPaths(publicDir: string): string[] {
  if (!fs.existsSync(publicDir)) {
    return [];
  }
  const urls: string[] = [];
  const onPath = new Set<string>();
  const walk = (dir: string): void => {
    // Follow directory symlinks so a symlinked dir's files get a route, agreeing
    // with copyPublicTree, which dereferences them into the artifact. Track only
    // the current ancestor chain so a symlink pointing at an ancestor can't
    // recurse forever, while sibling symlinks to the same real dir each still get
    // routed, matching the copy side, which does not dedup.
    const realDir = realpathOrNull(dir);
    if (realDir === null || onPath.has(realDir)) {
      return;
    }
    onPath.add(realDir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const stat = statOrNull(abs);
      if (stat?.isDirectory()) {
        walk(abs);
      } else if (stat?.isFile()) {
        urls.push(
          "/" + path.relative(publicDir, abs).split(path.sep).join("/"),
        );
      }
    }
    onPath.delete(realDir);
  };
  walk(publicDir);
  // Sort so the manifest's public routes are reproducible across machines,
  // independent of readdirSync order.
  return urls.sort();
}

/** The build's draft-mode secret, from `.next/prerender-manifest.json`. */
function readPreviewModeId(distDir: string): string | null {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(distDir, "prerender-manifest.json"), "utf-8"),
    );
    const id = manifest?.preview?.previewModeId;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function realpathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function statOrNull(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

/**
 * Prerendered pages are materialized as files whose names differ from their
 * URLs (`/secret` is `secret.html`, its RSC payload `secret.rsc.html`). The
 * catch-all static rule would serve those files at their own URLs, and a
 * middleware matcher written for `/secret` does not match `/secret.html`. Next
 * has no such URL, so send them to the compute, which answers as Next does.
 *
 * One rule keyed on the files' extensions, placed just before the catch-all,
 * not one alternative per file: per-file lists grow the routes by about 330
 * bytes per page and a list long enough to be useful does not compile under
 * the edge's regex size limit, so the deployment is rejected. Every earlier
 * rule a request can reach here through targets the compute, and the static
 * output holds no other file with these extensions outside `_next/` that an
 * earlier rule does not already serve (public files, and prerenders served at
 * their own URL, have exact routes), so the rule changes the answer only for
 * the prerendered files.
 */
function prerenderArtifactRoutes(
  ctx: BuildContext,
  basePath: string,
  computeName: string,
): RouteConfiguration[] {
  const extensions = new Set<string>();
  for (const prerender of ctx.outputs.prerenders) {
    if (!isFullyStaticPrerender(prerender, ctx.distDir)) {
      continue;
    }
    if (!prerender.fallback?.filePath) {
      continue;
    }
    const routePath = stripBasePath(prerender.pathname, basePath);
    if (routePath.startsWith("/_")) {
      continue;
    }
    const destFilename = prerenderDestFilename(
      routePath,
      prerender.fallback?.initialHeaders?.["content-type"],
    );
    if (destFilename === null || destFilename === routePath.slice(1)) {
      continue;
    }
    extensions.add(destFilename.slice(destFilename.lastIndexOf(".") + 1));
  }
  return artifactExtensionRoutes(extensions, basePath, computeName);
}

/** The single rule [prerenderArtifactRoutes] emits, or none without files. */
export function artifactExtensionRoutes(
  extensions: Iterable<string>,
  basePath: string,
  computeName: string,
): RouteConfiguration[] {
  const sorted = Array.from(new Set(extensions)).sort().map(escapeRegExp);
  if (sorted.length === 0) {
    return [];
  }
  return [
    {
      source: prependBasePath(
        basePath,
        `^/(?!_next/).+\\.(?:${sorted.join("|")})/?$`,
      ),
      target: { kind: "compute", computeName },
    },
  ];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isFullyStaticPrerender(
  prerender: PrerenderOutput,
  distDir: string,
): boolean {
  if (prerender.config.renderingMode === "PARTIALLY_STATIC") return false;
  if (prerender.fallback?.initialRevalidate !== false) return false;
  if (prerender.fallback?.postponedState) return false;
  if (hasUserCacheTags(prerender, distDir)) return false;
  return true;
}

function isRscOrSegmentPath(pathname: string): boolean {
  return pathname.endsWith(".rsc") || pathname.includes(".segments/");
}

/**
 * True when Next.js serves images through its own `/_next/image` endpoint.
 *
 * A configured loader (`imgix`, `cloudinary`, `akamai`, `custom`, or any
 * `loaderFile`) repoints `images.path` at that provider, so `/_next/image` is
 * never requested and the route + imageSettings would be dead weight.
 */
export function usesBuiltInImageLoader(images: Record<string, any>): boolean {
  if (images.loaderFile) return false;
  return images.loader === undefined || images.loader === "default";
}

function extractImageSettings(
  config: Record<string, any>,
): ImageSettings | undefined {
  const images = config?.images;
  if (!images || images.unoptimized) return undefined;
  if (!usesBuiltInImageLoader(images)) return undefined;

  const deviceSizes: number[] = images.deviceSizes ?? [];
  const imageSizes: number[] = images.imageSizes ?? [];
  const sizes = [...new Set([...deviceSizes, ...imageSizes])].sort(
    (a, b) => a - b,
  );

  return {
    sizes,
    domains: images.domains ?? [],
    remotePatterns: (images.remotePatterns ?? []).map(
      (p: {
        protocol?: string;
        hostname: string;
        port?: string;
        pathname?: string;
      }) => ({
        ...(p.protocol && { protocol: p.protocol }),
        hostname: p.hostname,
        ...(p.port && { port: p.port }),
        ...(p.pathname && { pathname: p.pathname }),
      }),
    ),
    formats: images.formats ?? [],
    minimumCacheTTL: images.minimumCacheTTL ?? 60,
    dangerouslyAllowSVG: images.dangerouslyAllowSVG ?? false,
  };
}

function generateMiddlewareSection(
  outputs: AdapterOutputs,
  config?: unknown,
): MiddlewareSection | undefined {
  const mw = outputs.middleware;
  if (!mw) return undefined;

  const matchers = mw.config.matchers;
  if (!matchers || matchers.length === 0) return undefined;

  const nextConfig = pickMiddlewareNextConfig(config);
  const locales = nextConfig?.i18n?.locales ?? [];
  const localizeOptions = {
    ...localizeOptionsFor(nextConfig),
    onUnrecognized: (regexSource: string) => {
      console.warn(
        `${MANIFEST_LOG_PREFIX} ${unlocalizedMatcherMessage(regexSource)}`,
      );
    },
  };
  const statements: MatcherStatement[] = [];
  for (const matcher of matchers) {
    const statement: MatcherStatement = {
      source: toFancyRegex(
        localizeMiddlewareMatcherRegex(
          matcher.sourceRegex,
          locales,
          localizeOptions,
        ),
      ),
    };
    if (matcher.has && matcher.has.length > 0) {
      statement.has = transformConditionEntries(matcher.has);
    }
    if (matcher.missing && matcher.missing.length > 0) {
      statement.missing = transformConditionEntries(matcher.missing, {
        negated: true,
      });
    }
    statements.push(statement);
  }

  statements.push({ source: toFancyRegex(NEXT_DATA_PATTERN) });

  return {
    preCache: {
      computeName: MIDDLEWARE_COMPUTE_NAME,
      includeBody: true,
      matcher: statements as [MatcherStatement, ...MatcherStatement[]],
    },
  };
}

export function transformConditionEntries(
  conditions: RouteHas[],
  options: { negated: boolean } = { negated: false },
): MatcherCondition[] {
  return conditions.map((condition) =>
    transformConditions([condition], options),
  );
}

export function transformConditions(
  conditions: RouteHas[],
  options: { negated: boolean } = { negated: false },
): MatcherCondition {
  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};

  for (const condition of conditions) {
    switch (condition.type) {
      case "header":
        assignOnce(
          headers,
          anchorHeaderName(condition.key),
          anchorValue(presenceOr(condition.value, ".+")),
        );
        break;
      case "query":
        assignOnce(
          query,
          anchorKey(condition.key),
          anchorValue(presenceOr(condition.value, ".+")),
        );
        break;
      case "cookie":
        assignOnce(
          headers,
          COOKIE_HEADER_KEY,
          options.negated
            ? missingCookiePattern(condition.key, condition.value)
            : hasCookiePattern(condition.key, condition.value),
        );
        break;
      case "host":
        assignOnce(
          headers,
          anchorHeaderName("host"),
          anchorHostValue(presenceOr(condition.value, ".+"), options.negated),
        );
        break;
    }
  }

  for (const pattern of Object.values(headers).concat(Object.values(query))) {
    toFancyRegex(pattern);
  }

  const result: MatcherCondition = {};
  if (Object.keys(headers).length > 0) result.headers = headers;
  if (Object.keys(query).length > 0) result.query = query;
  return result;
}

export function toFancyRegex(jsRegex: string): string {
  assertValidRegex(jsRegex);
  return jsRegex;
}

export function toRegex(routePath: string): string {
  const converted = routePath
    .replace(/\[\[\.\.\.(\w+)\]\]/g, "{*$1}")
    .replace(/\[\.\.\.(\w+)\]/g, "*$1")
    .replace(/\[(\w+)\]/g, ":$1");
  return toFancyRegex(
    replaceAnyCharClass(pathToRegexp(converted).regexp.source),
  );
}

function toTrailingSlashRegex(
  baseRegexSource: string,
  trailingSlash: boolean,
): string {
  if (trailingSlash) {
    return baseRegexSource.replace(/\$\/?$/, "") + "\\/$";
  }
  return baseRegexSource;
}

function prependBasePath(basePath: string, regexSource: string): string {
  if (!basePath) return regexSource;
  return `^${basePath}${regexSource.slice(1)}`;
}

export function buildComputeRoute(
  routePath: string,
  basePath: string,
  trailingSlash: boolean,
  computeName: string,
): RouteConfiguration {
  const baseRegex = toRegex(routePath);
  return {
    source: prependBasePath(
      basePath,
      toTrailingSlashRegex(baseRegex, trailingSlash),
    ),
    target: { kind: "compute", computeName },
    fallback: { kind: "static" },
  };
}

export function createSlashRedirect(
  routePath: string,
  basePath: string,
  trailingSlash: boolean,
): RouteConfiguration {
  // path-to-regexp emits a trailing optional-slash group like "(?:\/$)?$".
  // Strip it so the redirect source matches exactly one form of the URL —
  // otherwise the redirect target would also match the source and loop.
  const baseRegex = toRegex(routePath);
  const optionalSlashSuffix = "(?:\\/$)?$";
  const stripped = baseRegex.endsWith(optionalSlashSuffix)
    ? baseRegex.slice(0, -optionalSlashSuffix.length)
    : baseRegex.replace(/\$$/, "");

  if (trailingSlash) {
    // The root has no unslashed form: "/" is already slashed. Only a basePath
    // root has one (/docs -> /docs/). Without this, "/" matched its own
    // redirect and was sent to "//".
    if (routePath === "/") {
      return {
        source: `^${basePath}$`,
        target: {
          kind: "redirect",
          statusCode: 308,
          targetUri: `${basePath}/`,
        },
        fallback: { kind: "static" },
      };
    }
    // Match only the non-slashed form, redirect to the slashed form.
    return {
      source: prependBasePath(basePath, stripped + "$"),
      target: {
        kind: "redirect",
        statusCode: 308,
        targetUri: `${basePath}${routePath}/`,
      },
      fallback: { kind: "static" },
    };
  } else {
    // Match only the slashed form, redirect to the non-slashed form.
    return {
      source: prependBasePath(basePath, stripped + "\\/$"),
      target: {
        kind: "redirect",
        statusCode: 308,
        targetUri: `${basePath}${routePath}`,
      },
      fallback: { kind: "static" },
    };
  }
}

export function readRoutesManifestHeaders(
  distDir: string,
): RoutesManifestHeader[] {
  const filePath = path.join(distDir, "routes-manifest.json");
  if (!fs.existsSync(filePath)) {
    return [];
  }
  let data: { headers?: RoutesManifestHeader[] };
  try {
    data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (err) {
    throw new Error(
      `${MANIFEST_LOG_PREFIX} Failed to read or parse routes-manifest.json at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return Array.isArray(data.headers) ? data.headers : [];
}

/**
 * A headers() rule with any `has`/`missing` condition is skipped: route
 * conditions do not reach the router yet, so the rule would apply its headers
 * to every request.
 */
export function isConditionalHeaderRule(rule: RoutesManifestHeader): boolean {
  const hasConditions = rule.has ?? [];
  const missingConditions = rule.missing ?? [];
  return hasConditions.length > 0 || missingConditions.length > 0;
}

export function flattenHeaders(
  entries: RoutesManifestHeaderEntry[],
  source: string,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of entries) {
    try {
      validateHeaderName(entry.key);
      validateHeaderValue(entry.key, entry.value);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${MANIFEST_LOG_PREFIX} Invalid header "${entry.key}" in headers() rule (source: ${source}): ${reason}`,
      );
    }
    result[entry.key.toLowerCase()] = entry.value;
  }
  return result;
}

function transformHeaderRule(rule: RoutesManifestHeader): RouteConfiguration {
  const result: RouteConfiguration = {
    source: toFancyRegex(rule.regex),
    target: { kind: "headers" },
    headers: flattenHeaders(rule.headers, rule.source),
  };
  const condition = buildConditionFromRoute(rule);
  if (condition !== undefined) {
    result.condition = condition;
  }
  return result;
}

/**
 * The router sends `targetUri` without the request's query string, which Next
 * keeps, so next.config redirects go to the compute, where Next applies them.
 *
 * Two kinds stay at the edge because the router strips a trailing slash before
 * the compute sees the path: Next's own trailing-slash redirects (`priority`),
 * and rules whose source ends in a slash, which would no longer match.
 */
function isEdgeRedirect(route: Route): boolean {
  const source = route.source ?? "";
  return route.priority === true || (source !== "/" && source.endsWith("/"));
}

function transformRouteToRedirect(route: Route): RouteConfiguration {
  const targetUri = resolveRedirectTarget(route);
  const result: RouteConfiguration = {
    source: route.sourceRegex,
    target: {
      kind: "redirect",
      statusCode: route.status!,
      targetUri,
    },
  };
  return withCondition(result, buildConditionFromRoute(route));
}

/**
 * A conditioned route gets no fallback: when its condition fails the request
 * must fall through to the routes below, and a fallback would catch it
 * instead. An unconditioned route keeps the static fallback.
 */
function withCondition(
  route: RouteConfiguration,
  condition: LogicStatement | undefined,
): RouteConfiguration {
  if (condition) {
    route.condition = condition;
  } else {
    route.fallback = { kind: "static" };
  }
  return route;
}

/**
 * Resolve the redirect target URI from a route.
 *
 * Next.js's routing layer provides redirect targets in two forms:
 * 1. `destination` field with path-to-regexp style params (e.g., "/:file")
 * 2. `headers.Location` field with regex capture group refs (e.g., "/$1/")
 */
function resolveRedirectTarget(route: Route): string {
  if (route.destination) {
    return route.destination;
  }
  if (route.headers?.Location) {
    return route.headers.Location;
  }
  return "/";
}

function transformRouteToCompute(
  route: Route,
  computeName: string,
): RouteConfiguration {
  const result: RouteConfiguration = {
    source: route.sourceRegex,
    target: { kind: "compute", computeName },
  };
  return withCondition(result, buildConditionFromRoute(route));
}

function buildConditionFromRoute(route: {
  has?: RouteHas[];
  missing?: RouteHas[];
}): LogicStatement | undefined {
  const conditions: RouteCondition[] = [];

  if (route.has) {
    for (const c of route.has) {
      const mapped = mapCondition(c, false);
      if (mapped) conditions.push(mapped);
    }
  }
  if (route.missing) {
    for (const c of route.missing) {
      const mapped = mapCondition(c, true);
      if (mapped) conditions.push(mapped);
    }
  }

  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return { and: conditions };
}

function mapCondition(
  condition: RouteHas,
  isMissing: boolean,
): RouteCondition | undefined {
  const baseMap: Record<
    string,
    {
      operationType: RouteCondition["operationType"];
      key: string;
      value: string;
    }
  > = {
    header: { operationType: "Header", key: condition.key, value: "" },
    query: { operationType: "Query", key: condition.key, value: "" },
    cookie: { operationType: "Header", key: "cookie", value: condition.key },
    host: { operationType: "Header", key: "host", value: "" },
  };

  const base = baseMap[condition.type];
  if (!base) return undefined;

  if (isMissing) {
    // `missing` with a value means "absent or a different value" (NotEq);
    // without one it means "absent". Cookie stays Missing on the Cookie header.
    if (condition.type !== "cookie" && condition.value !== undefined) {
      return { ...base, value: condition.value, operation: "NotEq" };
    }
    return { ...base, operation: "Missing" };
  }

  switch (condition.type) {
    case "header":
    case "query":
      // `has` without a value means "present": Contains "". NotEq "" also
      // matched a request where the header or param was absent.
      return condition.value !== undefined
        ? { ...base, value: condition.value, operation: "Eq" }
        : { ...base, value: "", operation: "Contains" };
    case "cookie":
      return condition.value !== undefined
        ? {
            ...base,
            value: `${condition.key}=${condition.value}`,
            operation: "Contains",
          }
        : { ...base, value: condition.key, operation: "Contains" };
    case "host":
      return condition.value !== undefined
        ? { ...base, value: condition.value, operation: "Eq" }
        : { ...base, value: "", operation: "Contains" };
    default:
      return undefined;
  }
}

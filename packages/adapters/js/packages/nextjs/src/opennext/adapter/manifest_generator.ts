import type {
  HostingManifest,
  ManagedCompute,
  RouteConfiguration,
} from "@aws-amplifygen3/deployment-manifest";
import * as buildHelper from "@opennextjs/aws/build/helper.js";
import fs from "node:fs";
import path from "node:path";

import {
  readRequiredServerConfig,
  extractImageSettings,
  readRoutesManifest,
  readPagesManifest,
} from "./build_analyzer.js";
import {
  transformRedirectRule,
  transformRewriteRule,
  transformHeaderRule,
  isConditionalHeaderRule,
  createSlashRedirect,
  toTrailingSlashRegex,
  prependBasePath,
  buildComputeRoute,
  prerenderPageSource,
  validateCacheControl,
  generateMiddlewareSection,
  prerenderArtifactDenyRoutes,
} from "./route_transformer.js";
import logger from "@opennextjs/aws/logger.js";
import {
  MIDDLEWARE_COMPUTE_NAME,
  PRERENDERED_CACHE_CONTROL,
  PUBLIC_ASSET_CACHE_CONTROL,
} from "./types.js";
import type {
  ErrorPageInfo,
  PrerenderedPageInfo,
  RoutesManifestRewrite,
} from "./types.js";

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** The build's draft-mode secret, from `.next/prerender-manifest.json`. */
function readPreviewModeId(appBuildOutputPath: string): string | null {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(appBuildOutputPath, ".next", "prerender-manifest.json"),
        "utf-8",
      ),
    );
    const id = manifest?.preview?.previewModeId;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export function generateHostingManifest(
  options: buildHelper.BuildOptions,
  computeName: string,
  errorPages: ErrorPageInfo[] = [],
  hasMiddleware = false,
  prerenderedPages: PrerenderedPageInfo[] = [],
  packagePath = "",
): HostingManifest {
  const routes: RouteConfiguration[] = [];
  const config = readRequiredServerConfig(options.appBuildOutputPath);
  const basePath = config?.basePath ?? "";
  const trailingSlash = config?.trailingSlash === true;
  const imageSettings = extractImageSettings(config);
  const middleware = hasMiddleware
    ? generateMiddlewareSection(options.appBuildOutputPath, config)
    : undefined;

  // Read routes manifest for redirects/headers/rewrites
  const routesManifest = readRoutesManifest(options.appBuildOutputPath);

  // 1. Redirect rules (filter out internal redirects)
  if (routesManifest?.redirects) {
    for (const redirect of routesManifest.redirects) {
      if (redirect.internal === true) continue;
      routes.push(transformRedirectRule(redirect));
    }
  }

  // 2. Headers rules. Non-terminal, so they come before the asset routes: a
  // broad rule such as /(.*) setting CSP must also reach static bundles and
  // optimized images, as it does in Next.
  if (routesManifest?.headers) {
    for (const header of routesManifest.headers) {
      if (isConditionalHeaderRule(header)) {
        logger.warn(
          `[Next.js] Skipping headers() rule with a has/missing condition (source: ${header.source}); ` +
            `conditional headers() rules are not supported yet.`,
        );
        continue;
      }
      routes.push(transformHeaderRule(header));
    }
  }

  // 3. Static assets route. The route's own headers pin the immutable
  // Cache-Control, so a headers() Cache-Control cannot override it.
  routes.push({
    source: `^${basePath}/_next/static/.*$`,
    target: { kind: "static", cacheControl: IMMUTABLE_CACHE_CONTROL },
    headers: { "cache-control": IMMUTABLE_CACHE_CONTROL },
    fallback: { kind: "static" },
  });

  // 3b. Image optimization route
  if (imageSettings) {
    routes.push({
      source: toTrailingSlashRegex(`^${basePath}/_next/image$`, trailingSlash),
      target: { kind: "imageOptimization" },
      fallback: { kind: "compute", computeName },
    });
  }

  // 3c. Draft mode: requests carrying this build's bypass cookie go to the
  // compute before the cache, so `draftMode()` renders are never served from
  // a cached prerender. Hashed assets and image optimization never vary.
  const previewModeId = readPreviewModeId(options.appBuildOutputPath);
  if (previewModeId) {
    routes.push({
      source: `^${basePath}/(?!_next/(?:static|image)(?:/|$)).*$`,
      condition: {
        operationType: "Header",
        key: "cookie",
        value: `__prerender_bypass=${previewModeId}`,
        operation: "Contains",
      },
      lifecycle: "preCache",
      target: { kind: "compute", computeName },
      // A request without the cookie skips this route (an unmet condition
      // skips a route; a fallback only serves when the target misses).
    });
  }

  // Extract rewrite phases
  let beforeFilesRewrites: RoutesManifestRewrite[] = [];
  let afterFilesRewrites: RoutesManifestRewrite[] = [];
  let fallbackRewrites: RoutesManifestRewrite[] = [];

  if (routesManifest?.rewrites) {
    if (Array.isArray(routesManifest.rewrites)) {
      // Flat array = treat as afterFiles
      afterFilesRewrites = routesManifest.rewrites;
    } else {
      beforeFilesRewrites = routesManifest.rewrites.beforeFiles ?? [];
      afterFilesRewrites = routesManifest.rewrites.afterFiles ?? [];
      fallbackRewrites = routesManifest.rewrites.fallback ?? [];
    }
  }

  // 4. BeforeFiles rewrites
  for (const rewrite of beforeFilesRewrites) {
    routes.push(transformRewriteRule(rewrite, computeName));
  }

  // 5. App routes
  const appPathManifestPath = path.join(
    options.appBuildOutputPath,
    ".next",
    "app-path-routes-manifest.json",
  );

  const prerenderedRoutePaths = new Set(
    prerenderedPages.map((p) => p.routePath),
  );

  // Static-first rules for all prerendered pages. Must precede the dynamic
  // route regexes so exact paths like /en match before /[locale].
  // Uses a rewrite to map the URL to the .html file in the static bucket.
  //
  // App Router navigations and prefetches fetch the page URL with `RSC: 1`;
  // the HTML rewrites below would answer them with HTML and the client would
  // fall back to a full page load. One rule ahead of them sends every such
  // request to Next (one rule, not one per page, keeps large sites' routes
  // within the platform's size limit).
  if (prerenderedPages.length > 0) {
    routes.push({
      source: `^${basePath}(?:/(?!_next/(?:static|image)(?:/|$)).*)?$`,
      methods: ["GET", "HEAD"],
      condition: {
        operationType: "Header",
        key: "rsc",
        value: "1",
        operation: "Eq",
      },
      target: { kind: "compute", computeName },
    });
  }
  for (const page of prerenderedPages) {
    const redirect = createSlashRedirect(
      page.routePath,
      basePath,
      trailingSlash,
    );
    routes.push(redirect);

    const source = prerenderPageSource(page.routePath, basePath, trailingSlash);

    routes.push({
      source,
      methods: ["GET", "HEAD"],
      target: {
        kind: "rewrite",
        targetUri: `${basePath}/${page.destPath}`,
        cacheControl: PRERENDERED_CACHE_CONTROL,
      },
      fallback: { kind: "compute", computeName },
    });

    routes.push({
      source,
      methods: ["POST"],
      target: { kind: "compute", computeName },
    });
  }

  const appPathManifest: Record<string, string> = fs.existsSync(
    appPathManifestPath,
  )
    ? JSON.parse(fs.readFileSync(appPathManifestPath, "utf-8"))
    : {};

  // 5b. public/ files. Next serves public/ in the filesystem phase, so a public
  // file must win over dynamic routes, afterFiles rewrites, and fallback
  // rewrites — but not over redirects/beforeFiles.
  const routeOwnedUrlPaths = collectRouteOwnedUrlPaths(
    prerenderedRoutePaths,
    appPathManifest,
    readPagesManifest(options.appBuildOutputPath) ?? {},
  );
  for (const urlPath of collectPublicFileUrlPaths(
    path.join(options.appPath, "public"),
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

  for (const [key, routePath] of Object.entries(appPathManifest)) {
    // Already handled as a prerendered static page above
    if (prerenderedRoutePaths.has(routePath)) {
      continue;
    }

    const isApiRoute = key.endsWith("/route");
    const isDynamicRoute = routePath.includes("[");

    if (isApiRoute || isDynamicRoute) {
      // Dynamic and API routes: apply trailing slash regex adjustment, no redirect
      routes.push(
        buildComputeRoute(routePath, basePath, trailingSlash, computeName),
      );
    } else if (!isDynamicRoute) {
      // Static (non-parameterized) routes: emit redirect before content route
      const redirect = createSlashRedirect(routePath, basePath, trailingSlash);
      routes.push(redirect);

      // Content route with trailing slash regex adjustment
      routes.push(
        buildComputeRoute(routePath, basePath, trailingSlash, computeName),
      );
    }
  }

  // 6. AfterFiles rewrites
  for (const rewrite of afterFilesRewrites) {
    routes.push(transformRewriteRule(rewrite, computeName));
  }

  // 7. Fallback rewrites
  for (const rewrite of fallbackRewrites) {
    routes.push(transformRewriteRule(rewrite, computeName));
  }

  for (const errorPage of errorPages) {
    const escapedFilename = escapeRegExp(errorPage.destFilename);
    routes.push({
      source: `^${basePath}/${escapedFilename}$`,
      target: { kind: "static" },
      statusCode: errorPage.statusCode,
      fallback: { kind: "compute", computeName },
    });
  }

  // Prerendered files at their own URLs, just before the catch-all.
  routes.push(
    ...prerenderArtifactDenyRoutes(
      prerenderedPages.map((page) => page.destPath),
      basePath,
      computeName,
    ),
  );

  routes.push({
    source: "^/.*$",
    target: {
      kind: "static",
      cacheControl: PRERENDERED_CACHE_CONTROL,
    },
    fallback: { kind: "compute", computeName },
  });

  for (const route of routes) {
    if (
      route.target?.kind === "static" &&
      "cacheControl" in route.target &&
      route.target.cacheControl
    ) {
      validateCacheControl(route.target.cacheControl, route.source);
    }
  }

  // For a monorepo (npm-workspaces) app, OpenNext nests the standalone server
  // and the server runtime entrypoint under the app's package path
  // (e.g. compute/default/apps/web/index.js). The proxy resolves "./server.js"
  // relative to its own bundled file, so the nested entrypoint runs as-is — but
  // the manifest must point at the nested path, not a bare "index.js" that
  // exists nowhere. For a single-package app packagePath is empty and this
  // reduces to "index.js" at the compute root.
  const defaultEntrypoint = packagePath
    ? path.posix.join(packagePath.split(path.sep).join("/"), "index.js")
    : "index.js";

  const computeEntries: Record<string, ManagedCompute> = {
    [computeName]: {
      runtime: "NodeJs-24.x",
      directory: `compute/${computeName}`,
      entrypoint: defaultEntrypoint,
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

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectRouteOwnedUrlPaths(
  prerenderedRoutePaths: Set<string>,
  appPathManifest: Record<string, string>,
  pagesManifest: Record<string, string>,
): Set<string> {
  const owned = new Set<string>(prerenderedRoutePaths);
  const claim = (routePath: string): void => {
    if (routePath.startsWith("/_")) {
      return;
    }
    if (routePath.includes("[")) {
      return;
    }
    owned.add(routePath);
  };
  for (const routePath of Object.values(appPathManifest)) {
    claim(routePath);
  }
  for (const routePath of Object.keys(pagesManifest)) {
    claim(routePath);
  }
  return owned;
}

function collectPublicFileUrlPaths(publicDir: string): string[] {
  if (!fs.existsSync(publicDir)) {
    return [];
  }
  const urls: string[] = [];
  const onPath = new Set<string>();
  const walk = (dir: string): void => {
    // Follow directory symlinks so a symlinked dir's files get a route, agreeing
    // with the copy side that dereferences them into the artifact. Track only the
    // current ancestor chain so a symlink pointing at an ancestor can't recurse
    // forever, while sibling symlinks to the same real dir each still get routed.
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

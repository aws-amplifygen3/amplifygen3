import path from "node:path";
import type {
  HostingManifest,
  RouteConfiguration,
  ManagedCompute,
  ImageSettings,
} from "@aws-amplifygen3/deployment-manifest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import type { NuxtBuildInfo } from "./types.js";
import { RouteRuleParser } from "./route-rule-parser.js";
import {
  globToRegex,
  literalPathToRegex,
  encodedPathToRegex,
  routePatternToRegex,
} from "./glob-to-regex.js";
import { prependBaseURL } from "./fs-utils.js";

const COMPUTE_NAME = "default";
const STATIC_ASSETS_DIR = "static";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const PRERENDER_CACHE_CONTROL = "public, max-age=3600";

/**
 * Produces the complete Amplify HostingManifest from analyzed Nuxt build info.
 *
 * Route generation order (evaluated top-to-bottom by the data plane):
 * 1. `_nuxt/*` — immutable hashed assets
 * 2. Image optimization route (if IPX detected) — `/_ipx/**`
 * 3. Route-rule-derived routes (from RouteRuleParser)
 * 4. Prerendered page routes — static target with compute fallback
 * 5. Error page routes (404.html, 500.html) — static target with status code
 * 6. Catch-all — static target with compute fallback (SSR) or static-only
 */
export class ManifestGenerator {
  constructor(private buildInfo: NuxtBuildInfo) {}

  generate(): HostingManifest {
    const routes = this.generateRoutes();
    for (const route of routes) assertValidRegex(route.source);
    const compute = this.generateCompute();
    const imageSettings = this.generateImageSettings();

    const manifest: HostingManifest = {
      version: 1,
      routes,
      compute,
      staticAssets: STATIC_ASSETS_DIR,
    };

    if (imageSettings) {
      manifest.imageSettings = imageSettings;
    }

    return manifest;
  }

  private generateRoutes(): RouteConfiguration[] {
    const routes: RouteConfiguration[] = [];
    const { nitroConfig, hasSSR } = this.buildInfo;
    const baseURL = nitroConfig.baseURL;

    // 1. _nuxt/* immutable hashed assets
    routes.push(this.generateNuxtAssetsRoute(baseURL, nitroConfig.cdnURL));

    // 2. Image optimization route (if IPX detected)
    if (this.buildInfo.hasIPXImageOptimization && hasSSR) {
      routes.push(this.generateIPXRoute(baseURL));
    }

    // 2b. Server handlers (`server/api/**`, `server/routes/**`) go straight to
    // the compute. A static-first rule from routeRules (a `/**` headers rule)
    // would otherwise reach them through the fallback, which the platform
    // serves without the query string.
    if (hasSSR) {
      for (const route of this.buildInfo.serverRoutes ?? []) {
        if (route === "/**" || route === "/") continue;
        routes.push({
          source: routePatternToRegex(route, baseURL),
          target: { kind: "compute", computeName: COMPUTE_NAME },
          fallback: { kind: "compute", computeName: COMPUTE_NAME },
        });
      }
    }

    // 3. Route-rule-derived routes
    if (hasSSR) {
      const parser = new RouteRuleParser(baseURL, COMPUTE_NAME);
      const ruleRoutes = parser.parseAll(nitroConfig.routeRules);
      const prerenderedRoutes = [
        ...this.generateEncodedPrerenderedRoutes(ruleRoutes, baseURL),
        ...this.servePrerenderedPathsStatically(ruleRoutes, baseURL),
      ];
      for (const route of prerenderedRoutes) {
        // Nitro expands wildcard destinations using the request path and query.
        // Defer after static optimization so prerendered files cannot shadow
        // these redirects, which must go directly to the compute.
        if (
          route.target?.kind === "redirect" &&
          route.target.targetUri.endsWith("/**")
        ) {
          routes.push({
            ...route,
            target: { kind: "compute", computeName: COMPUTE_NAME },
          });
        } else {
          routes.push(route);
        }
      }
    }

    if (!hasSSR)
      routes.push(...this.generateEncodedPrerenderedRoutes([], baseURL));

    // 4. Prerendered page routes (excluding error pages handled separately)
    // Sort by routePath for deterministic ordering across builds
    const errorPagePaths = new Set(["404", "500", "/404", "/500"]);
    const sortedPages = [...this.buildInfo.prerenderedPages].sort((a, b) =>
      a.routePath.localeCompare(b.routePath),
    );
    for (const page of sortedPages) {
      // Skip error pages — they get their own routes with statusCode
      if (
        errorPagePaths.has(page.routePath) ||
        page.htmlPath === "404.html" ||
        page.htmlPath === "500.html" ||
        page.routePath.includes("%")
      ) {
        continue;
      }
      routes.push(this.generatePrerenderedPageRoute(page.routePath, baseURL));
    }

    // 5. Error page routes (404.html, 500.html)
    const has404 = this.buildInfo.prerenderedPages.some(
      (p) => p.htmlPath === "404.html",
    );
    const has500 = this.buildInfo.prerenderedPages.some(
      (p) => p.htmlPath === "500.html",
    );

    if (has404) {
      routes.push(this.generateErrorPageRoute(404, baseURL));
    }
    if (has500) {
      routes.push(this.generateErrorPageRoute(500, baseURL));
    }

    // 6. Catch-all route(s)
    routes.push(...this.generateCatchAllRoute(baseURL, hasSSR));

    return routes;
  }

  private generateCompute(): Record<string, ManagedCompute> {
    if (!this.buildInfo.hasSSR) {
      return {};
    }

    return {
      [COMPUTE_NAME]: {
        runtime: "NodeJs-24.x",
        directory: "compute/default",
        entrypoint: "index.js",
      },
    };
  }

  private generateImageSettings(): ImageSettings | undefined {
    if (
      !this.buildInfo.hasIPXImageOptimization ||
      !this.buildInfo.imageConfig
    ) {
      return undefined;
    }

    const config = this.buildInfo.imageConfig;

    return {
      sizes: config.sizes,
      domains: config.domains ?? [],
      remotePatterns: config.remotePatterns.map((rp) => ({
        ...(rp.protocol ? { protocol: rp.protocol as "http" | "https" } : {}),
        hostname: rp.hostname,
        ...(rp.port ? { port: rp.port } : {}),
        ...(rp.pathname ? { pathname: rp.pathname } : {}),
      })),
      formats: config.formats,
      minimumCacheTTL: 60,
      dangerouslyAllowSVG: false,
    };
  }

  /**
   * Generates the `_nuxt/*` immutable hashed assets route.
   * If cdnURL is set, adjusts the pattern to account for CDN prefix.
   */
  private generateNuxtAssetsRoute(
    baseURL: string,
    cdnURL?: string,
  ): RouteConfiguration {
    let pattern: string;
    if (cdnURL) {
      // When CDN URL is configured, the _nuxt assets are served from the CDN.
      // Remove trailing slash from cdnURL to avoid double slashes.
      const cdn = cdnURL.endsWith("/") ? cdnURL.slice(0, -1) : cdnURL;
      // Route sources are matched against the request path. A cdnURL with a
      // scheme and host therefore only matches when the hosting platform also
      // exposes the full URL to route matching; otherwise the path portion alone
      // should be used.
      pattern = `${cdn}/_nuxt/**`;
    } else {
      pattern = prependBaseURL("/_nuxt/**", baseURL);
    }

    const source = globToRegex(pattern);

    return {
      source,
      target: {
        kind: "static",
        cacheControl: IMMUTABLE_CACHE_CONTROL,
      },
      fallback: {
        kind: "static",
      },
    };
  }

  /**
   * Publishes the image optimization route. The pattern is derived from the
   * resolved optimizer endpoint (`imageConfig.baseURL`, already app-base
   * prefixed by the module) so it matches the URL the runtime provider emits.
   * Falls back to the base-prefixed `/_ipx` for stock detection paths that do
   * not carry an endpoint.
   */
  private generateIPXRoute(baseURL: string): RouteConfiguration {
    const endpoint =
      this.buildInfo.imageConfig?.baseURL ?? prependBaseURL("/_ipx", baseURL);
    const normalized = endpoint.endsWith("/")
      ? endpoint.slice(0, -1)
      : endpoint;
    const source = globToRegex(`${normalized}/**`);

    return {
      source,
      target: {
        kind: "imageOptimization",
      },
      fallback: {
        kind: "compute",
        computeName: COMPUTE_NAME,
      },
    };
  }

  /**
   * A route rule that targets the compute (`isr`, `swr`, `cors`) can match a
   * path the prerenderer wrote to the static output, for example a page the
   * crawler reached. The server bundle does not serve prerendered files, so
   * such a request would fail at the compute instead of returning the page.
   *
   * For every prerendered path a compute-first rule matches, an exact static
   * route carrying the rule's headers is emitted ahead of the rule. The file
   * is served statically with the same cache-control or CORS headers, and
   * paths under the rule that have no file still reach the compute.
   */
  private servePrerenderedPathsStatically(
    ruleRoutes: RouteConfiguration[],
    baseURL: string,
  ): RouteConfiguration[] {
    const prerendered = (this.buildInfo.prerenderedPaths ?? [])
      .filter((p) => !p.includes("%"))
      .map((p) => prependBaseURL(p, baseURL));
    if (prerendered.length === 0) return ruleRoutes;

    const claimed = new Set<string>();
    const routes: RouteConfiguration[] = [];
    for (const rule of ruleRoutes) {
      let shadowed = false;
      if (rule.target?.kind === "compute") {
        const matcher = new RegExp(rule.source);
        for (const requestPath of prerendered) {
          if (claimed.has(requestPath) || !matcher.test(requestPath)) continue;
          claimed.add(requestPath);
          const barePath = requestPath.replace(/\/$/, "");
          // Nitro serves public assets with either trailing-slash spelling.
          // Keep both static when the rule would otherwise send them to compute.
          const allowTrailingSlash =
            barePath !== "" &&
            matcher.test(barePath) &&
            matcher.test(`${barePath}/`);
          const fileRoute = this.prerenderedFileRoute(
            requestPath,
            requestPath,
            rule,
            allowTrailingSlash,
          );
          if (allowTrailingSlash) {
            claimed.add(barePath);
            claimed.add(`${barePath}/`);
          }
          routes.push(fileRoute);
          // An exact rule for a prerendered path is fully replaced by its
          // file route; keeping it would add a route no request can reach.
          if (fileRoute.source === rule.source) shadowed = true;
        }
      }
      if (!shadowed) routes.push(rule);
    }
    return routes;
  }

  /**
   * Static route for one prerendered file, with the headers of the rule it
   * would otherwise have matched. The default prerender cache-control applies
   * only when the rule does not set its own.
   */
  private prerenderedFileRoute(
    requestPath: string,
    filePath: string,
    rule: RouteConfiguration,
    allowTrailingSlash: boolean,
    encodedSource?: string,
  ): RouteConfiguration {
    const headers = rule.headers ? { ...rule.headers } : undefined;
    const setsCacheControl = Object.keys(headers ?? {}).some(
      (key) => key.toLowerCase() === "cache-control",
    );
    return {
      source: allowTrailingSlash
        ? `${(encodedSource ?? literalPathToRegex(requestPath.replace(/\/$/, ""))).slice(0, -1)}/?$`
        : (encodedSource ?? literalPathToRegex(requestPath)),
      target: {
        ...(!encodedSource && requestPath === filePath
          ? { kind: "static" as const }
          : { kind: "rewrite" as const, targetUri: filePath }),
        ...(!setsCacheControl ? { cacheControl: PRERENDER_CACHE_CONTROL } : {}),
      },
      ...(headers ? { headers } : {}),
      fallback: rule.fallback,
    };
  }

  /** Map a Nitro-relative path into the manifest's static asset directory. */
  private prerenderedStaticPath(routePath: string): string {
    const staticDir = path.resolve(this.buildInfo.outputDir, STATIC_ASSETS_DIR);
    const relative = path.relative(
      staticDir,
      path.resolve(this.buildInfo.publicDir),
    );
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(
        "Nuxt publicDir must be within the manifest static directory",
      );
    }
    const prefix = relative.split(path.sep).join("/");
    return prependBaseURL(routePath, prefix ? `/${prefix}` : "/");
  }

  private generateEncodedPrerenderedRoutes(
    ruleRoutes: RouteConfiguration[],
    baseURL: string,
  ): RouteConfiguration[] {
    const routes: RouteConfiguration[] = [];
    const paths = new Set([
      ...(this.buildInfo.prerenderedPaths ?? []),
      ...this.buildInfo.prerenderedPages.map((page) => page.routePath),
    ]);
    const errorPaths = new Set(
      this.buildInfo.prerenderedPages
        .filter(
          (page) =>
            page.htmlPath === "404.html" || page.htmlPath === "500.html",
        )
        .map((page) => page.routePath),
    );
    for (const filePath of paths) {
      if (errorPaths.has(filePath)) continue;
      const decodedPath = prependBaseURL(filePath, baseURL);
      // Keep the decoded prerender route's policy across its encoded aliases.
      const rule = ruleRoutes.find((route) =>
        new RegExp(route.source).test(decodedPath),
      );
      const source = encodedPathToRegex(decodedPath);
      if (!source) continue;
      if (rule?.target?.kind === "redirect") {
        routes.push({ ...rule, source });
      } else if (rule?.target?.kind === "compute") {
        const matcher = new RegExp(rule.source);
        const bare = decodedPath.replace(/\/$/, "");
        const trailingSlash =
          bare !== "" && matcher.test(bare) && matcher.test(`${bare}/`);
        routes.push(
          this.prerenderedFileRoute(
            decodedPath,
            this.prerenderedStaticPath(filePath),
            rule,
            trailingSlash,
            trailingSlash ? encodedPathToRegex(bare) : source,
          ),
        );
      } else {
        routes.push({
          ...(rule ?? {}),
          source,
          target: {
            ...(rule?.target ?? { cacheControl: PRERENDER_CACHE_CONTROL }),
            kind: "rewrite",
            targetUri: this.prerenderedStaticPath(filePath),
          },
          fallback:
            rule?.fallback ??
            (this.buildInfo.hasSSR
              ? { kind: "compute", computeName: COMPUTE_NAME }
              : { kind: "static" }),
        });
      }
    }
    return routes;
  }

  private generatePrerenderedPageRoute(
    routePath: string,
    baseURL: string,
  ): RouteConfiguration {
    // A prerendered page is one URL, not a pattern.
    const filePath = prependBaseURL(routePath, baseURL);
    return {
      source: literalPathToRegex(filePath),
      target: {
        kind: "static",
        cacheControl: PRERENDER_CACHE_CONTROL,
      },
      fallback: this.buildInfo.hasSSR
        ? { kind: "compute", computeName: COMPUTE_NAME }
        : { kind: "static" },
    };
  }

  private generateErrorPageRoute(
    statusCode: 404 | 500,
    baseURL: string,
  ): RouteConfiguration {
    const pattern = prependBaseURL(`/${statusCode}.html`, baseURL);
    const source = globToRegex(pattern);

    return {
      source,
      target: {
        kind: "static",
      },
      statusCode,
      fallback: this.buildInfo.hasSSR
        ? { kind: "compute", computeName: COMPUTE_NAME }
        : { kind: "static" },
    };
  }

  /**
   * Generates the catch-all route as the last entry.
   * SSR: static target with compute fallback
   * Static-only: static target with static fallback
   *
   * When baseURL is non-trivial (e.g., "/app"), also generates an exact-match
   * route for the bare base path so requests to "/app" (no trailing slash)
   * are not missed by the "/**" pattern.
   */
  private generateCatchAllRoute(
    baseURL: string,
    hasSSR: boolean,
  ): RouteConfiguration[] {
    const routes: RouteConfiguration[] = [];
    const fallback = hasSSR
      ? { kind: "compute" as const, computeName: COMPUTE_NAME }
      : { kind: "static" as const };

    // If baseURL is non-trivial, add an exact-match route for the bare path
    if (baseURL && baseURL !== "/") {
      const base = baseURL.endsWith("/") ? baseURL.slice(0, -1) : baseURL;
      const bareSource = globToRegex(base);
      routes.push({
        source: bareSource,
        target: { kind: "static" },
        fallback,
      });
    }

    const pattern = prependBaseURL("/**", baseURL);
    const source = globToRegex(pattern);
    routes.push({
      source,
      target: { kind: "static" },
      fallback,
    });

    return routes;
  }
}

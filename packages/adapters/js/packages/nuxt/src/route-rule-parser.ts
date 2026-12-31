import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import type { NitroRouteRule } from "./types.js";
import { routePatternToRegex } from "./glob-to-regex.js";
import {
  buildCacheControlValue,
  disablesCaching,
  hasCacheControl,
  NO_CACHE_CONTROL,
} from "./cache-control.js";

/**
 * Converts Nitro `routeRules` into Amplify `RouteConfiguration` entries.
 *
 * Route rules are processed in priority order:
 * 1. Redirect rules (`redirect` property)
 * 2. Cache-control / SWR / ISR rules
 * 3. CORS header rules (`cors: true`)
 * 4. SSR-disabled routes (`ssr: false`)
 * 5. Custom header rules (`headers` property)
 */
export class RouteRuleParser {
  constructor(
    private baseURL: string,
    private computeName: string,
  ) {}

  /**
   * Processes all route rules and returns RouteConfiguration entries
   * in priority order.
   */
  parseAll(routeRules: Record<string, NitroRouteRule>): RouteConfiguration[] {
    const redirectRoutes: RouteConfiguration[] = [];
    const noCacheRoutes: RouteConfiguration[] = [];
    const cacheRoutes: RouteConfiguration[] = [];
    const corsRoutes: RouteConfiguration[] = [];
    const spaRoutes: RouteConfiguration[] = [];
    const headerRules = new Map<string, Record<string, string>>();

    for (const [pattern, rule] of Object.entries(routeRules)) {
      if (pattern.startsWith("/_nuxt")) {
        continue;
      }
      const normalizedPattern = pattern.replace(/\/$/, "") || "/";
      // An empty later alias also replaces an earlier header-only rule.
      headerRules.delete(normalizedPattern);
      if (rule.redirect) {
        redirectRoutes.push(this.parseRedirect(pattern, rule));
      } else if (disablesCaching(rule) && !rule.cors && rule.ssr !== false) {
        noCacheRoutes.push(this.parseNoCache(pattern, rule));
      } else if (
        (rule.swr !== undefined && rule.swr !== false) ||
        (rule.isr !== undefined && rule.isr !== false)
      ) {
        cacheRoutes.push(this.parseCacheControl(pattern, rule));
      } else if (rule.cors) {
        corsRoutes.push(this.parseCorsHeaders(pattern, rule));
      } else if (rule.ssr === false) {
        spaRoutes.push(this.parseSPARoute(pattern, rule));
      } else if (rule.headers && Object.keys(rule.headers).length > 0) {
        // Nitro's matcher normalizes a trailing slash, with the last rule for
        // the same path taking precedence.
        headerRules.set(normalizedPattern, rule.headers);
      }

      // Warn about combined properties that are silently dropped due to precedence
      this.warnDroppedProperties(pattern, rule);
    }

    return [
      ...redirectRoutes,
      // Before the caching routes: Hosting takes the first route that matches,
      // so a broader swr route listed first would answer for an excluded path.
      ...noCacheRoutes,
      ...cacheRoutes,
      ...corsRoutes,
      ...spaRoutes,
      ...this.parseHeaderRules(headerRules),
    ];
  }

  /**
   * A fixed-prefix /** header rule applies to every descendant, not just the
   * first route that Hosting matches. Flatten that hierarchy into each child's
   * headers, then emit children before their parents.
   * These rules also select static-first delivery for prerendered pages, with
   * compute fallback. Keep that delivery route rather than replacing it with
   * accumulating headers-kind routes.
   */
  private parseHeaderRules(
    rules: ReadonlyMap<string, Record<string, string>>,
  ): RouteConfiguration[] {
    const entries = [...rules];
    const isParent = (parent: string, child: string) => {
      if (parent === child || !parent.endsWith("/**")) return false;
      const prefix = parent.slice(0, -3);
      if (prefix.includes("*") || prefix.includes(":")) return false;
      return child === prefix || child.startsWith(`${prefix}/`);
    };
    const routes: RouteConfiguration[] = [];
    const visited = new Set<string>();
    const emit = (pattern: string, ownHeaders: Record<string, string>) => {
      if (visited.has(pattern)) return;
      visited.add(pattern);
      for (const [child, childHeaders] of entries) {
        if (isParent(pattern, child)) emit(child, childHeaders);
      }
      const parents = entries
        .filter(([parent]) => isParent(parent, pattern))
        .sort(([a], [b]) => b.length - a.length);
      const headers = { ...ownHeaders };
      const names = new Set(
        Object.keys(headers).map((key) => key.toLowerCase()),
      );
      // HTTP header names are case-insensitive: a child's spelling must not
      // leave a differently cased parent key that can overwrite its value.
      for (const [, parentHeaders] of parents) {
        for (const [key, value] of Object.entries(parentHeaders)) {
          const name = key.toLowerCase();
          if (!names.has(name)) {
            headers[key] = value;
            names.add(name);
          }
        }
      }
      const route = this.parseCustomHeaders(pattern, { headers });
      // Normalized literal paths must keep both slash spellings, even when
      // there is no parent; otherwise a standalone `/page/` loses its route.
      if (
        pattern !== "/" &&
        !pattern.includes("*") &&
        !route.source.endsWith("/?$")
      ) {
        route.source = route.source.slice(0, -1) + "/?$";
      }
      routes.push(route);
    };
    for (const [pattern, headers] of entries) emit(pattern, headers);
    return routes;
  }

  /**
   * Generates a redirect route configuration.
   * Uses statusCode from the rule, defaulting to 307.
   */
  parseRedirect(pattern: string, rule: NitroRouteRule): RouteConfiguration {
    const source = this.patternToSource(pattern);
    const statusCode = rule.redirect?.statusCode ?? 307;
    const targetUri = rule.redirect?.to ?? "/";

    return {
      source,
      target: {
        kind: "redirect",
        statusCode,
        targetUri,
      },
      fallback: {
        kind: "compute",
        computeName: this.computeName,
      },
    };
  }

  /**
   * Generates a cache-control route configuration from SWR or ISR settings.
   *
   * The cache TTL is always one year (`s-maxage + stale-while-revalidate`):
   * - swr/isr: number `N` → `s-maxage=N, stale-while-revalidate={31536000 - N}`
   * - swr/isr: true       → `s-maxage=0, stale-while-revalidate=31536000`
   */
  parseCacheControl(pattern: string, rule: NitroRouteRule): RouteConfiguration {
    const source = this.patternToSource(pattern);
    const cacheControl = this.buildCacheControlValue(rule);

    const headers: Record<string, string> = {};
    if (cacheControl) {
      headers["cache-control"] = cacheControl;
    }

    // Merge any additional custom headers from the rule, but don't let
    // a custom cache-control override the computed SWR/ISR value
    if (rule.headers) {
      if (cacheControl) {
        for (const [key, value] of Object.entries(rule.headers)) {
          if (key.toLowerCase() !== "cache-control") {
            headers[key] = value;
          }
        }
      } else {
        Object.assign(headers, rule.headers);
      }
    }

    return {
      source,
      target: {
        kind: "compute",
        computeName: this.computeName,
      },
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      fallback: {
        kind: "compute",
        computeName: this.computeName,
      },
    };
  }

  /**
   * Generates a compute route for a rule that turns caching off
   * (`swr: false` / `isr: false`). It keeps the rule's own headers and sends
   * {@link NO_CACHE_CONTROL} unless the rule sets its own `cache-control`.
   */
  parseNoCache(pattern: string, rule: NitroRouteRule): RouteConfiguration {
    const headers: Record<string, string> = { ...rule.headers };
    if (!hasCacheControl(headers)) {
      headers["cache-control"] = NO_CACHE_CONTROL;
    }
    return {
      source: this.patternToSource(pattern),
      target: { kind: "compute", computeName: this.computeName },
      headers,
      fallback: { kind: "compute", computeName: this.computeName },
    };
  }

  /**
   * Generates CORS headers for a route with `cors: true`.
   *
   * Default CORS headers:
   * - Access-Control-Allow-Origin: *
   * - Access-Control-Allow-Methods: GET,HEAD,PUT,PATCH,POST,DELETE
   * - Access-Control-Allow-Headers: *
   */
  parseCorsHeaders(pattern: string, rule: NitroRouteRule): RouteConfiguration {
    const source = this.patternToSource(pattern);

    const headers: Record<string, string> = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,HEAD,PUT,PATCH,POST,DELETE",
      "Access-Control-Allow-Headers": "*",
    };

    // Merge additional custom headers, but don't override CORS defaults (case-insensitive)
    if (rule.headers) {
      const existingKeys = new Set(
        Object.keys(headers).map((k) => k.toLowerCase()),
      );
      for (const [key, value] of Object.entries(rule.headers)) {
        if (!existingKeys.has(key.toLowerCase())) {
          headers[key] = value;
        }
      }
    }

    return {
      source,
      target: {
        kind: "compute",
        computeName: this.computeName,
      },
      headers,
      fallback: {
        kind: "compute",
        computeName: this.computeName,
      },
    };
  }

  /**
   * Generates a static route for `ssr: false` patterns (SPA mode).
   * Uses static target with compute fallback so API routes still work.
   */
  parseSPARoute(pattern: string, rule: NitroRouteRule): RouteConfiguration {
    const source = this.patternToSource(pattern);

    const config: RouteConfiguration = {
      source,
      target: {
        kind: "static",
      },
      fallback: {
        kind: "compute",
        computeName: this.computeName,
      },
    };

    // Include any custom headers from the rule
    if (rule.headers && Object.keys(rule.headers).length > 0) {
      config.headers = { ...rule.headers };
    }

    return config;
  }

  /**
   * A headers-only rule says nothing about where the response comes from, so
   * it serves like the catch-all (static first, compute fallback) and adds its
   * headers. Targeting the compute here sent every prerendered page and public
   * asset under `/**` to the server, which does not serve static files.
   */
  private parseCustomHeaders(
    pattern: string,
    rule: NitroRouteRule,
  ): RouteConfiguration {
    const source = this.patternToSource(pattern);

    return {
      source,
      target: { kind: "static" },
      headers: { ...rule.headers },
      fallback: {
        kind: "compute",
        computeName: this.computeName,
      },
    };
  }

  private patternToSource(pattern: string): string {
    return routePatternToRegex(pattern, this.baseURL);
  }

  private warnDroppedProperties(pattern: string, rule: NitroRouteRule): void {
    const UNSUPPORTED_PROPS = ["proxy", "cache", "prerender"] as const;

    const supportedProperties: string[] = [];
    if (rule.redirect) supportedProperties.push("redirect");
    if (rule.swr !== undefined) supportedProperties.push("swr");
    if (rule.isr !== undefined) supportedProperties.push("isr");
    if (rule.cors) supportedProperties.push("cors");
    if (rule.ssr === false) supportedProperties.push("ssr:false");
    // `headers` is merged (not dropped) by the swr/isr, cors, and ssr:false
    // handlers, and the adapter itself injects a `cache-control` header onto
    // every swr/isr rule (see `stampIsrCacheControlHeaders`). Only `redirect`
    // ignores custom headers, so only flag `headers` as a dropped property when
    // a redirect wins.
    const headersDropped = rule.redirect !== undefined;
    if (
      headersDropped &&
      rule.headers &&
      Object.keys(rule.headers).length > 0
    ) {
      supportedProperties.push("headers");
    }

    const unsupportedProperties: string[] = [];
    for (const prop of UNSUPPORTED_PROPS) {
      if (rule[prop]) unsupportedProperties.push(prop);
    }

    const allProperties = [...supportedProperties, ...unsupportedProperties];

    if (allProperties.length > 1) {
      console.warn(
        `[nuxt] Warning: Route rule "${pattern}" has multiple properties (${allProperties.join(", ")}). ` +
          `Only "${allProperties[0]}" will be applied; the rest are handled by Nitro at runtime.`,
      );
    } else if (
      supportedProperties.length === 0 &&
      unsupportedProperties.length > 0
    ) {
      for (const prop of unsupportedProperties) {
        console.warn(
          `[nuxt] Warning: Route rule "${pattern}" uses "${prop}", which is not supported by the Amplify adapter and will be handled by Nitro at runtime.`,
        );
      }
    }
  }

  /**
   * Builds a cache-control header value from SWR or ISR settings. Delegates to
   * the shared {@link buildCacheControlValue} so the directive emitted on the
   * compute response (via `RouteRuleNormalizer`) and the one written into the
   * manifest stay identical.
   */
  private buildCacheControlValue(rule: NitroRouteRule): string | undefined {
    return buildCacheControlValue(rule);
  }
}

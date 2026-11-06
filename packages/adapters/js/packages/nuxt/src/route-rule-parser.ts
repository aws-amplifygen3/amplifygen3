import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import type { NitroRouteRule } from "./types.js";
import { globToRegex } from "./glob-to-regex.js";
import { prependBaseURL } from "./fs-utils.js";
import { buildCacheControlValue } from "./cache-control.js";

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
    const cacheRoutes: RouteConfiguration[] = [];
    const corsRoutes: RouteConfiguration[] = [];
    const spaRoutes: RouteConfiguration[] = [];
    const headerRoutes: RouteConfiguration[] = [];

    for (const [pattern, rule] of Object.entries(routeRules)) {
      if (pattern.startsWith("/_nuxt")) {
        continue;
      }
      if (rule.redirect) {
        redirectRoutes.push(this.parseRedirect(pattern, rule));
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
        headerRoutes.push(this.parseCustomHeaders(pattern, rule));
      }

      // Warn about combined properties that are silently dropped due to precedence
      this.warnDroppedProperties(pattern, rule);
    }

    return [
      ...redirectRoutes,
      ...cacheRoutes,
      ...corsRoutes,
      ...spaRoutes,
      ...headerRoutes,
    ];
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
    const fullPattern = prependBaseURL(pattern, this.baseURL);
    return globToRegex(fullPattern);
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

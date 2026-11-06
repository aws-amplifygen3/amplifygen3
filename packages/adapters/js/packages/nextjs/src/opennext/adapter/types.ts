export interface RouteHasCondition {
  type: "header" | "cookie" | "query" | "host";
  key: string;
  value?: string;
}

export interface RoutesManifestRewrite {
  source: string;
  destination: string;
  regex: string;
  has?: RouteHasCondition[];
  missing?: RouteHasCondition[];
}

export interface RoutesManifestRedirect {
  source: string;
  destination: string;
  regex: string;
  statusCode?: number;
  permanent?: boolean;
  internal?: boolean;
  has?: RouteHasCondition[];
  missing?: RouteHasCondition[];
}

export interface RoutesManifestHeaderEntry {
  key: string;
  value: string;
}

export interface RoutesManifestHeader {
  source: string;
  regex: string;
  headers: RoutesManifestHeaderEntry[];
  has?: RouteHasCondition[];
  missing?: RouteHasCondition[];
  basePath?: boolean;
  locale?: boolean;
}

export interface RoutesManifest {
  rewrites?:
    | RoutesManifestRewrite[]
    | {
        beforeFiles?: RoutesManifestRewrite[];
        afterFiles?: RoutesManifestRewrite[];
        fallback?: RoutesManifestRewrite[];
      };
  redirects?: RoutesManifestRedirect[];
  headers?: RoutesManifestHeader[];
}

export interface MiddlewareManifest {
  version: number;
  sortedMiddleware: string[];
  middleware: Record<string, MiddlewareEntry>;
  functions: Record<string, unknown>;
}

/** `.next/server/functions-config-manifest.json`. Next.js >= 15.2 records a
 *  Node-runtime middleware here under `/_middleware` (a `proxy.ts` on 16.0–16.1,
 *  or a `middleware.ts` with `runtime: "nodejs"`) and leaves
 *  `middleware-manifest.json` empty. */
export interface FunctionsConfigManifest {
  version: number;
  functions: Record<string, { runtime?: string; matchers?: unknown[] }>;
}

export interface MiddlewareEntry {
  files: string[];
  name: string;
  page: string;
  matchers: MiddlewareMatcher[];
  skipProxyUrlNormalize?: boolean;
  skipTrailingSlashRedirect?: boolean;
}

export interface MiddlewareMatcher {
  regexp: string;
  originalSource?: string;
  has?: RouteHasCondition[];
  missing?: RouteHasCondition[];
}

export interface PrerenderManifest {
  routes: Record<
    string,
    {
      initialRevalidateSeconds: number | false;
      srcRoute: string;
      dataRoute: string;
      initialStatus?: number;
      experimentalPPR?: boolean;
    }
  >;
  dynamicRoutes: Record<string, unknown>;
}

export interface PrerenderedPageInfo {
  routePath: string;
  sourcePath: string;
  destPath: string;
}

export interface ErrorPageInfo {
  sourcePath: string;
  destFilename: string;
  statusCode: number;
}

export const PRERENDERED_CACHE_CONTROL = "public, max-age=3600";

export const PUBLIC_ASSET_CACHE_CONTROL = "public, max-age=0, s-maxage=3600";

export const MIDDLEWARE_COMPUTE_NAME = "middleware";

/**
 * Ensures `_next/data` routes are always matched by middleware, even when
 * excluded by negative lookahead patterns in the original matchers.
 * Per the Amplify Middleware-Adapter API spec, data routes must always be
 * forwarded through middleware so that server-side transitions behave
 * identically to full-page navigations.
 */
export const NEXT_DATA_PATTERN = "^/_next/data/.*$";

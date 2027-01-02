export interface RouteHas {
  type: "header" | "cookie" | "query" | "host";
  key: string;
  value?: string;
}

export interface Route {
  source?: string;
  sourceRegex: string;
  destination?: string;
  headers?: Record<string, string>;
  has?: RouteHas[];
  missing?: RouteHas[];
  status?: number;
  priority?: boolean;
}

export interface RoutesManifestHeaderEntry {
  key: string;
  value: string;
}

export interface RoutesManifestHeader {
  source: string;
  regex: string;
  headers: RoutesManifestHeaderEntry[];
  has?: RouteHas[];
  missing?: RouteHas[];
  basePath?: boolean;
  locale?: boolean;
}

/**
 * `routing.rsc` as Next 16.2 and later report it. The fields past the first
 * four are optional so hand-built contexts in tests type-check; readers fall
 * back to Next's own values.
 */
export interface RoutesManifestRsc {
  header: string;
  varyHeader: string;
  contentTypeHeader: string;
  prefetchHeader: string;
  didPostponeHeader?: string;
  suffix?: string;
  prefetchSegmentHeader?: string;
  prefetchSegmentSuffix?: string;
  prefetchSegmentDirSuffix?: string;
  clientParamParsing?: boolean;
  clientParamParsingOrigins?: string[];
  dynamicRSCPrerender?: boolean;
  /** Not reported by Next 16; kept for existing test fixtures only. */
  suffixes?: {
    static: string;
    dynamic: string;
    prefetch: string;
  };
}

export interface Routing {
  beforeMiddleware: Route[];
  beforeFiles: Route[];
  afterFiles: Route[];
  dynamicRoutes: Route[];
  onMatch: Route[];
  fallback: Route[];
  shouldNormalizeNextData: boolean;
  rsc: RoutesManifestRsc;
}

export interface OutputConfig {
  maxDuration?: number;
  preferredRegion?: string | string[];
  env?: Record<string, string>;
}

export interface EdgeRuntimeInfo {
  modulePath: string;
  entryKey: string;
  handlerExport: string;
}

export interface PagesOutput {
  type: "PAGES";
  id: string;
  filePath: string;
  pathname: string;
  sourcePage: string;
  runtime: "nodejs" | "edge";
  assets: Record<string, string>;
  wasmAssets?: Record<string, string>;
  edgeRuntime?: EdgeRuntimeInfo;
  config: OutputConfig;
}

export interface PagesApiOutput {
  type: "PAGES_API";
  id: string;
  filePath: string;
  pathname: string;
  sourcePage: string;
  runtime: "nodejs" | "edge";
  assets: Record<string, string>;
  wasmAssets?: Record<string, string>;
  edgeRuntime?: EdgeRuntimeInfo;
  config: OutputConfig;
}

export interface AppPageOutput {
  type: "APP_PAGE";
  id: string;
  filePath: string;
  pathname: string;
  sourcePage: string;
  runtime: "nodejs" | "edge";
  assets: Record<string, string>;
  wasmAssets?: Record<string, string>;
  edgeRuntime?: EdgeRuntimeInfo;
  config: OutputConfig;
}

export interface AppRouteOutput {
  type: "APP_ROUTE";
  id: string;
  filePath: string;
  pathname: string;
  sourcePage: string;
  runtime: "nodejs" | "edge";
  assets: Record<string, string>;
  wasmAssets?: Record<string, string>;
  edgeRuntime?: EdgeRuntimeInfo;
  config: OutputConfig;
}

export interface PrerenderFallback {
  filePath: string | undefined;
  initialStatus?: number;
  initialHeaders?: Record<string, string | string[]>;
  initialExpiration?: number;
  initialRevalidate?: number | false;
  postponedState: string | undefined;
}

export interface PrerenderOutput {
  type: "PRERENDER";
  id: string;
  pathname: string;
  parentOutputId: string;
  groupId: number;
  pprChain?: {
    headers: Record<string, string>;
  };
  parentFallbackMode?: false | null | string;
  fallback?: PrerenderFallback;
  config: {
    allowQuery?: string[];
    allowHeader?: string[];
    bypassFor?: RouteHas[];
    renderingMode?: "STATIC" | "PARTIALLY_STATIC";
    partialFallback?: boolean;
    bypassToken?: string;
  };
}

export interface StaticFileOutput {
  type: "STATIC_FILE";
  id: string;
  filePath: string;
  pathname: string;
  immutableHash: string | undefined;
}

export interface MiddlewareMatcher {
  source: string;
  sourceRegex: string;
  has: RouteHas[] | undefined;
  missing: RouteHas[] | undefined;
}

export interface MiddlewareOutput {
  type: "MIDDLEWARE";
  id: string;
  filePath: string;
  pathname: string;
  sourcePage: string;
  runtime: "nodejs" | "edge";
  assets: Record<string, string>;
  wasmAssets?: Record<string, string>;
  edgeRuntime?: EdgeRuntimeInfo;
  config: OutputConfig & {
    matchers?: MiddlewareMatcher[];
  };
}

export interface AdapterOutputs {
  pages: PagesOutput[];
  middleware?: MiddlewareOutput;
  appPages: AppPageOutput[];
  pagesApi: PagesApiOutput[];
  appRoutes: AppRouteOutput[];
  prerenders: PrerenderOutput[];
  staticFiles: StaticFileOutput[];
}

export interface BuildContext {
  routing: Routing;
  outputs: AdapterOutputs;
  projectDir: string;
  repoRoot: string;
  distDir: string;
  config: Record<string, any>;
  nextVersion: string;
  buildId: string;
}

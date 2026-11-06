// Auto-generated from deployment-specification.json — do not edit manually

export interface HostingManifest {
  version: number;
  routes: RouteConfiguration[];
  compute: Record<string, Compute>;
  staticAssets: string;
  imageSettings?: ImageSettings;
  middleware?: MiddlewareSection;
}

export type RouteLifecycle = "preCache" | "postCache";

export type RouteConditionType = "Header" | "Path" | "Query";

export type Operation =
  "Contains" | "StartsWith" | "EndsWith" | "Eq" | "NotEq" | "Missing";

export type ComputeRuntime = "NodeJs-24.x";

export interface MiddlewareSection {
  preCache?: MiddlewareConfig;
}

export interface MiddlewareConfig {
  computeName: string;
  matcher: [MatcherStatement, ...MatcherStatement[]];
  includeBody: boolean;
}

export interface MatcherStatement {
  source: string;
  has?: MatcherCondition[];
  missing?: MatcherCondition[];
}

export interface MatcherCondition {
  headers?: Record<string, string>;
  query?: Record<string, string>;
}

export interface ImageSettings {
  sizes: number[];
  domains: string[];
  remotePatterns: RemotePattern[];
  formats: string[];
  minimumCacheTTL: number;
  dangerouslyAllowSVG: boolean;
}

export interface RemotePattern {
  protocol?: "http" | "https";
  hostname: string;
  port?: string;
  pathname?: string;
}

export interface RouteConfiguration {
  source: string;
  methods?: (
    "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"
  )[];
  target?: RouteTarget;
  condition?: LogicStatement;
  lifecycle?: RouteLifecycle;
  statusCode?: number;
  headers?: Record<string, string>;
  fallback?: RouteTarget;
}

export interface RouteCondition {
  operationType: RouteConditionType;
  key: string;
  value: string;
  operation: Operation;
}

export interface ManagedCompute {
  runtime: ComputeRuntime;
  directory: string;
  entrypoint: string;
}

export interface CustomerProvidedCompute {
  type: string;
  arn: string;
}

export interface ImageOptimizationRouteTarget {
  kind: "imageOptimization";
  cacheControl?: string;
}

export interface RedirectRouteTarget {
  kind: "redirect";
  statusCode: number;
  targetUri: string;
}

export interface RewriteRouteTarget {
  kind: "rewrite";
  targetUri: string;
  cacheControl?: string;
}

export interface ComputeRouteTarget {
  kind: "compute";
  computeName: string;
}

export interface StaticRouteTarget {
  kind: "static";
  cacheControl?: string;
}

export interface HeadersRouteTarget {
  kind: "headers";
}

export type RouteTarget =
  | ImageOptimizationRouteTarget
  | RedirectRouteTarget
  | RewriteRouteTarget
  | ComputeRouteTarget
  | StaticRouteTarget
  | HeadersRouteTarget;

export type LogicStatement =
  RouteCondition | { and: LogicStatement[] } | { or: LogicStatement[] };

export type Compute = ManagedCompute | CustomerProvidedCompute;

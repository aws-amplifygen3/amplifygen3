import fs from "node:fs";
import path from "node:path";
import type { ImageSettings } from "@aws-amplifygen3/deployment-manifest";
import type {
  FunctionsConfigManifest,
  PrerenderManifest,
  RoutesManifest,
  MiddlewareManifest,
} from "./types.js";

export function readRequiredServerConfig(
  appBuildOutputPath: string,
): Record<string, any> | undefined {
  const filePath = path.join(
    appBuildOutputPath,
    ".next",
    "required-server-files.json",
  );
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  const data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  return data?.config;
}

export function readBasePath(appBuildOutputPath: string): string {
  const config = readRequiredServerConfig(appBuildOutputPath);
  return config?.basePath ?? "";
}

export function hasCustomerCacheHandler(appBuildOutputPath: string): boolean {
  const config = readRequiredServerConfig(appBuildOutputPath);
  return typeof config?.cacheHandler === "string" && config.cacheHandler !== "";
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

export function extractImageSettings(
  config: Record<string, any> | undefined,
): ImageSettings | undefined {
  const images = config?.images;
  if (!images || images.unoptimized) {
    return undefined;
  }
  if (!usesBuiltInImageLoader(images)) {
    return undefined;
  }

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

export function readImageSettings(
  appBuildOutputPath: string,
): ImageSettings | undefined {
  const config = readRequiredServerConfig(appBuildOutputPath);
  return extractImageSettings(config);
}

// Only used for testing
export function readTrailingSlash(appBuildOutputPath: string): boolean {
  const config = readRequiredServerConfig(appBuildOutputPath);
  return config?.trailingSlash === true;
}

export function readPrerenderManifest(
  appBuildOutputPath: string,
): PrerenderManifest | undefined {
  const filePath = path.join(
    appBuildOutputPath,
    ".next",
    "prerender-manifest.json",
  );
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  let data: any;
  try {
    data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (err) {
    throw new Error(
      `[Next.js] Failed to read or parse prerender-manifest.json at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!data.routes || typeof data.routes !== "object") {
    throw new Error(
      `[Next.js] Invalid prerender-manifest.json: missing "routes" field`,
    );
  }
  return data;
}

export function readRoutesManifest(
  appBuildOutputPath: string,
): RoutesManifest | undefined {
  const filePath = path.join(
    appBuildOutputPath,
    ".next",
    "routes-manifest.json",
  );
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return {
      rewrites: data.rewrites,
      redirects: data.redirects,
      headers: data.headers,
    };
  } catch (err) {
    throw new Error(
      `[Next.js] Failed to read or parse routes-manifest.json at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Pages-router route pathnames from `.next/server/pages-manifest.json`, mapping
 * each route (e.g. `/dashboard`, `/api/hello`) to its compiled file. This is the
 * only manifest that surfaces pages-router pages and pages API routes; the
 * app-path-routes-manifest covers the app router alone.
 */
export function readPagesManifest(
  appBuildOutputPath: string,
): Record<string, string> | undefined {
  const filePath = path.join(
    appBuildOutputPath,
    ".next",
    "server",
    "pages-manifest.json",
  );
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (err) {
    throw new Error(
      `[Next.js] Failed to read or parse pages-manifest.json at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function readMiddlewareManifest(
  appBuildOutputPath: string,
): MiddlewareManifest | undefined {
  const filePath = path.join(
    appBuildOutputPath,
    ".next",
    "server",
    "middleware-manifest.json",
  );
  if (!fs.existsSync(filePath)) return undefined;
  let data: any;
  try {
    data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (err) {
    throw new Error(
      `[Next.js] Failed to read or parse middleware-manifest.json at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!data.sortedMiddleware || !data.middleware) {
    throw new Error(
      `[Next.js] Invalid middleware-manifest.json: missing required fields`,
    );
  }
  return data as MiddlewareManifest;
}

export function readFunctionsConfigManifest(
  appBuildOutputPath: string,
): FunctionsConfigManifest | undefined {
  const filePath = path.join(
    appBuildOutputPath,
    ".next",
    "server",
    "functions-config-manifest.json",
  );
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (err) {
    throw new Error(
      `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * True when the app's middleware was compiled for the Node.js runtime rather
 * than the edge runtime. Next.js then lists it in
 * functions-config-manifest.json as `/_middleware` and leaves
 * middleware-manifest.json without a `/` entry. The OpenNext build path hosts
 * edge-runtime middleware only; see bundleMiddleware.
 */
export function hasNodeRuntimeMiddleware(appBuildOutputPath: string): boolean {
  const edge = readMiddlewareManifest(appBuildOutputPath)?.middleware?.["/"];
  if (edge) return false;
  const fns = readFunctionsConfigManifest(appBuildOutputPath)?.functions ?? {};
  return "/_middleware" in fns;
}

/**
 * Populated from the Nitro object in the `compiled` hook rather than
 * by parsing the `nitro.json` file on disk. The interface itself remains
 * the contract between the extractor and downstream generators.
 */
export interface NuxtBuildInfo {
  /** Absolute path to .output/ */
  outputDir: string;
  /** Absolute path to .output/public/ */
  publicDir: string;
  /** Absolute path to .output/server/ */
  serverDir: string;
  /** Whether the build includes SSR (universal rendering) */
  hasSSR: boolean;
  /** Nuxt version detected from package.json */
  nuxtVersion: string;
  /** Nitro configuration read from the Nitro object (nitro.options) */
  nitroConfig: NitroConfig;
  /** Prerendered HTML pages found in .output/public/ */
  prerenderedPages: PrerenderedPage[];
  /**
   * Request paths (without the app base) of every file the prerenderer wrote
   * to the public output: configured and crawled pages and their payload
   * files. A request for one of these has a static file to serve; the server
   * bundle does not serve them, so routes must not send it to the compute.
   */
  prerenderedPaths?: string[];
  /**
   * Route paths of server handlers (`server/api/**`, `server/routes/**`),
   * which must always reach the compute. Nitro's `/**` catch-all style paths
   * are kept as written.
   */
  serverRoutes?: string[];
  /** Whether @nuxt/image with IPX provider is detected */
  hasIPXImageOptimization: boolean;
  /** Image optimization config if detected */
  imageConfig?: NuxtImageConfig;
}

export interface NitroConfig {
  routeRules: Record<string, NitroRouteRule>;
  baseURL: string;
  publicAssets: PublicAssetDir[];
  preset: string;
  /** CDN URL for static assets (from app.cdnURL in nuxt.config) */
  cdnURL?: string;
}

export interface NitroRouteRule {
  redirect?: { to: string; statusCode?: number };
  headers?: Record<string, string>;
  cors?: boolean;
  swr?: number | boolean;
  isr?: number | boolean;
  prerender?: boolean;
  ssr?: boolean;
  proxy?: string;
  cache?: Record<string, unknown>;
}

export interface PrerenderedPage {
  routePath: string;
  htmlPath: string;
}

export interface PublicAssetDir {
  dir: string;
  maxAge?: number;
}

export interface RemoteImagePattern {
  protocol?: string;
  hostname: string;
  port?: string;
  pathname?: string;
}

export interface NuxtImageConfig {
  provider: string;
  sizes: number[];
  formats: string[];
  /**
   * Endpoint the optimizer serves from (already app-base-prefixed). The
   * manifest derives the image optimization route from this so it matches the
   * URL the runtime provider emits.
   */
  baseURL?: string;
  /** Hostnames the optimizer is allowed to fetch remote originals from. */
  domains?: string[];
  remotePatterns: RemoteImagePattern[];
}

/**
 * Marker stamped onto the Nitro config by the Amplify Nuxt module
 * (`nitro.options.amplify.image`). Its presence tells the extractor that the
 * `amplify` image provider is active and carries the width/format allowlist the
 * provider emits — plus the remote-source allowlist (`domains`/
 * `remotePatterns`) so the optimizer may fetch originals hosted elsewhere —
 * so the manifest advertises matching `imageSettings`.
 */
export interface AmplifyNitroImageMarker {
  provider: string;
  baseURL: string;
  sizes: number[];
  formats: string[];
  domains?: string[];
  remotePatterns?: RemoteImagePattern[];
}

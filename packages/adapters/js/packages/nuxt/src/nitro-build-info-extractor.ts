import type { Nitro } from "nitropack";
import fsp from "node:fs/promises";
import path from "node:path";
import type {
  NuxtBuildInfo,
  NitroConfig,
  NitroRouteRule,
  PrerenderedPage,
  NuxtImageConfig,
  AmplifyNitroImageMarker,
} from "./types.js";

const DEFAULT_IMAGE_SIZES = [320, 640, 768, 1024, 1280, 1536];
const DEFAULT_IMAGE_FORMATS = ["webp", "avif", "jpeg", "png", "gif"];

/**
 * Crawled routes can carry the app base (links in rendered HTML include it);
 * configured routes do not. Strip it so both are keyed the same way.
 */
function stripBaseURL(routePath: string, baseURL: string): string {
  if (!baseURL || baseURL === "/") return routePath;
  const base = baseURL.endsWith("/") ? baseURL.slice(0, -1) : baseURL;
  if (routePath === base) return "/";
  return routePath.startsWith(base + "/")
    ? routePath.slice(base.length)
    : routePath;
}

/** Preserve literal percent signs when a configured route is not a valid URI. */
function decodePrerenderRoute(route: string): string {
  try {
    return decodeURI(route);
  } catch {
    return route;
  }
}

export class NitroBuildInfoExtractor {
  constructor(private nitro: Nitro) {}

  async extract(): Promise<NuxtBuildInfo> {
    const options = this.nitro.options;
    const outputDir = options.output.dir;
    const publicDir = options.output.publicDir;
    const serverDir = options.output.serverDir;

    const nitroConfig: NitroConfig = {
      routeRules: (options.routeRules ?? {}) as Record<string, NitroRouteRule>,
      baseURL: options.baseURL || "/",
      publicAssets: options.publicAssets ?? [],
      preset: String(options.preset ?? "node-server"),
    };

    const hasSSR = await this.detectSSR(serverDir);
    const prerenderedPages = this.detectPrerenderedPages();
    const prerenderedPaths = this.detectPrerenderedPaths(nitroConfig.baseURL);
    const { detected, config } = this.detectImageOptimization();

    return {
      outputDir,
      publicDir,
      serverDir,
      hasSSR,
      nuxtVersion: this.extractNuxtVersion(),
      nitroConfig,
      prerenderedPages,
      prerenderedPaths,
      serverRoutes: this.detectServerRoutes(),
      hasIPXImageOptimization: detected,
      imageConfig: config,
    };
  }

  /**
   * Routes of the app's own server handlers. Nitro records scanned handlers
   * (`server/api`, `server/routes`) and configured ones with a `route`;
   * middleware has none and is skipped.
   */
  private detectServerRoutes(): string[] {
    const handlers = [
      ...(this.nitro.scannedHandlers ?? []),
      ...(this.nitro.options.handlers ?? []),
    ];
    const routes = new Set<string>();
    for (const handler of handlers) {
      if (handler.middleware || !handler.route) continue;
      routes.add(handler.route);
    }
    return [...routes].sort();
  }

  private async detectSSR(serverDir: string): Promise<boolean> {
    const serverEntry = path.join(serverDir, "index.mjs");
    try {
      await fsp.access(serverEntry);
      return true;
    } catch {
      return false;
    }
  }

  private detectPrerenderedPages(): PrerenderedPage[] {
    const routes = this.nitro.options.prerender?.routes ?? [];
    // Nitro decodes configured routes once before choosing their output files.
    return routes.map((route) => {
      const routePath = decodePrerenderRoute(route);
      const htmlPath =
        routePath === "/" ? "index.html" : `${routePath.slice(1)}/index.html`;
      return { routePath, htmlPath };
    });
  }

  /**
   * Every path with a prerendered file: the configured `prerender.routes` and
   * what the prerenderer actually wrote, which includes pages reached through
   * `crawlLinks` and the `_payload.json` files next to them. Entries the
   * prerenderer skipped or failed on have no file and are left out.
   */
  private detectPrerenderedPaths(baseURL: string): string[] {
    const paths = new Set<string>(
      (this.nitro.options.prerender?.routes ?? []).map(decodePrerenderRoute),
    );
    for (const route of this.nitro._prerenderedRoutes ?? []) {
      if (!route.route || route.skip || route.error) continue;
      paths.add(stripBaseURL(route.route, baseURL));
    }
    return [...paths].sort();
  }

  private detectImageOptimization(): {
    detected: boolean;
    config?: NuxtImageConfig;
  } {
    const options = this.nitro.options as unknown as Record<string, unknown>;

    // Preferred signal: the Amplify Nuxt module stamps its provider config onto
    // the Nitro options. When present, the `amplify` provider is active and
    // emits URLs on the optimizer's query-string contract.
    const amplifyMarker = (
      options.amplify as { image?: AmplifyNitroImageMarker }
    )?.image;
    if (amplifyMarker) {
      return {
        detected: true,
        config: {
          provider: amplifyMarker.provider || "amplify",
          baseURL: amplifyMarker.baseURL,
          sizes: amplifyMarker.sizes ?? DEFAULT_IMAGE_SIZES,
          formats: amplifyMarker.formats ?? DEFAULT_IMAGE_FORMATS,
          domains: amplifyMarker.domains ?? [],
          remotePatterns: amplifyMarker.remotePatterns ?? [],
        },
      };
    }

    // Backward-compat: detect a stock `@nuxt/image` / IPX setup so existing
    // builds still emit an image optimization route.
    const modules = options.modules as string[] | undefined;
    const routeRules = this.nitro.options.routeRules ?? {};

    const hasIpxRouteRule = Object.keys(routeRules).some((key) =>
      key.includes("_ipx"),
    );

    const hasNuxtImageModule = modules?.some(
      (m) => m === "@nuxt/image" || m.includes("@nuxt/image"),
    );

    if (!hasIpxRouteRule && !hasNuxtImageModule) {
      return { detected: false };
    }

    const config: NuxtImageConfig = {
      provider: "ipx",
      sizes: DEFAULT_IMAGE_SIZES,
      formats: ["webp", "jpeg", "png", "gif"],
      domains: [],
      remotePatterns: [],
    };

    return { detected: true, config };
  }

  private extractNuxtVersion(): string {
    const framework = this.nitro.options.framework as
      { name?: string; version?: string } | undefined;
    return framework?.version ?? "unknown";
  }
}

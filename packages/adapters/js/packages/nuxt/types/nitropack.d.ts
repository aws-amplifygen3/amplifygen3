declare module "nitropack" {
  interface NitroRouteRules {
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

  interface NitroOptions {
    rootDir: string;
    baseURL: string;
    preset: string | undefined;
    output: {
      dir: string;
      serverDir: string;
      publicDir: string;
    };
    routeRules: { [path: string]: NitroRouteRules };
    publicAssets: Array<{ dir: string; maxAge?: number }>;
    prerender: { routes: string[] };
    framework: { name: string; version: string };
    handlers: NitroEventHandler[];
  }

  interface NitroEventHandler {
    /** Path prefix or route; absent for middleware. */
    route?: string;
    middleware?: boolean;
  }

  interface PrerenderRoute {
    /** Request path, as the prerenderer fetched it (without the app base). */
    route: string;
    /** Path of the written file, relative to the public output directory. */
    fileName?: string;
    /** Set when the route was not written to disk. */
    skip?: boolean;
    error?: unknown;
  }

  interface Nitro {
    options: NitroOptions;
    /** Handlers Nitro discovered under server/api and server/routes. */
    scannedHandlers: NitroEventHandler[];
    /**
     * Routes the prerenderer wrote to the public output directory. Populated
     * by the prerender step, which runs before the final build, so it is
     * complete by the time the `compiled` hook fires.
     */
    _prerenderedRoutes?: PrerenderRoute[];
  }
}

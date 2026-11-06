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

  interface Nitro {
    options: NitroOptions;
    /** Handlers Nitro discovered under server/api and server/routes. */
    scannedHandlers: NitroEventHandler[];
  }
}

import { startProxy } from "@aws-amplifygen3/nodejs-server-runtime";

/**
 * Middleware compute entrypoint. Imports the generated ./server.mjs which
 * starts an HTTP listener around the Fetch-style middleware handler.
 *
 * See proxy-entrypoint.ts for the SSR equivalent.
 */

// Injected by esbuild `define` in bundleMiddleware (createAmplifyBundle.ts).
// This is the single source of truth for the health path constant.
declare const __MIDDLEWARE_HEALTH_PATH__: string;

startProxy({
  serverEntry: "./server.mjs",
  moduleSystem: "esm",
  envMapping: { host: "HOSTNAME", port: "PORT" },
  healthCheck: { path: __MIDDLEWARE_HEALTH_PATH__ },
  logPrefix: "[middleware]",
}).catch((err) => {
  process.stderr.write(
    `[middleware] Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});

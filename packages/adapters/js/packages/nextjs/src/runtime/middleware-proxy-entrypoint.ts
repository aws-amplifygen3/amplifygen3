import { startProxy } from "@aws-amplifygen3/nodejs-server-runtime";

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

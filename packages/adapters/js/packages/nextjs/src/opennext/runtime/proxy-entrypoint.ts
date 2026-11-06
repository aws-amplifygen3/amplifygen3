import { AsyncLocalStorage } from "node:async_hooks";
import {
  restoreForwardedHost,
  startProxy,
} from "@aws-amplifygen3/nodejs-server-runtime";

/**
 * SSR compute entrypoint. Imports Next's standalone ./server.js which
 * creates its own http.createServer and listens on HOSTNAME:PORT.
 *
 * Default health-check "/" works because any HTTP response signals readiness.
 * See middleware-proxy-entrypoint.ts for the middleware equivalent.
 */

// OpenNext patches next-server.js to read request context from
// `globalThis.__openNextAls`, which its own request handler creates. This
// compute serves through Next's standalone server instead, so the store was
// never created and every App Router render threw "Cannot read properties of
// undefined (reading 'getStore')". With an empty store Next falls back to its
// own waitUntil handling.
declare global {
  // eslint-disable-next-line no-var
  var __openNextAls: AsyncLocalStorage<unknown> | undefined;
}
globalThis.__openNextAls ??= new AsyncLocalStorage();

// Next builds request URLs from Host (trustHostHeader, patched into server.js
// at build time); the viewer's host has to be back on the request first.
restoreForwardedHost();

startProxy({
  serverEntry: "./server.js",
  moduleSystem: "cjs",
  envMapping: { host: "HOSTNAME", port: "PORT" },
  // Next's standalone server registers its own SIGTERM handler unless this
  // is set. Verified per version: 14.2 and 15.0–15.5 drain and exit 0
  // (benign); Next 16 exits 143 by design, which hosting runtimes report
  // as an unclean shutdown. Next <16 builds route
  // through THIS path today, so this is insurance, deliberately so: a 15.x
  // backport of the 16 behavior would otherwise silently break every
  // shutdown here, exactly how the 16 change broke the nextjs path. Signal
  // lifecycle stays with the runtime proxy on both paths.
  extraEnv: { NEXT_MANUAL_SIG_HANDLE: "1" },
  logPrefix: "[opennext]",
}).catch((err) => {
  process.stderr.write(
    `[opennext] Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});

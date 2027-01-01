import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  restoreForwardedHost,
  startProxy,
} from "@aws-amplifygen3/nodejs-server-runtime";
import type { ProxyConfig } from "@aws-amplifygen3/nodejs-server-runtime";

/**
 * Generic Node.js server compute entrypoint.
 *
 * The hosting runtime provides the HTTP listen address via
 * AWS_LAMBDA_HTTP_ENDPOINT. startProxy parses that endpoint, exposes it to the
 * application server as plain HOST/PORT, loads the server entry, then installs
 * the readiness wait and SIGTERM graceful shutdown from the runtime proxy.
 *
 * Top-level await keeps this module's evaluation blocked on the application's
 * listen() instead of deferring it a microtask via .catch(), so the server is
 * accepting connections as early as possible. See the runtime proxy's
 * startProxy for the full rationale.
 */

// Injected by esbuild `define` when the compute artifact is bundled.
declare const __AMPLIFY_SERVER_ENTRY__: string;
declare const __AMPLIFY_MODULE_SYSTEM__: "cjs" | "esm";
declare const __AMPLIFY_APP_CWD__: string;

// Filesystem paths are built with path operations, never URL arithmetic: a
// project directory named `My%20App`, `App#2` or `100%` is a literal name, and
// a URL join would decode or truncate it.
const launcherDir = path.dirname(fileURLToPath(import.meta.url));
const serverEntryPath = path.join(
  launcherDir,
  ...__AMPLIFY_SERVER_ENTRY__.split("/"),
);

const config: ProxyConfig = {
  // The ESM loader resolves a specifier as a URL. An absolute path survives
  // only when converted with pathToFileURL, which percent-encodes the
  // characters a raw path would misparse. CJS require takes the path as is.
  serverEntry:
    __AMPLIFY_MODULE_SYSTEM__ === "esm"
      ? pathToFileURL(serverEntryPath).href
      : serverEntryPath,
  moduleSystem: __AMPLIFY_MODULE_SYSTEM__,
  envMapping: { host: "HOST", port: "PORT" },
  // Only set when absent: a value supplied by the platform or the customer
  // is preserved exactly, including an empty string.
  extraEnv:
    process.env.NODE_ENV === undefined ? { NODE_ENV: "production" } : undefined,
  logPrefix: "[nodejs]",
};

restoreForwardedHost();

// Before any application code runs, the process moves to the application's
// working directory: the packaged app root, or the nominated directory inside
// it. The hosting runtime may start the launcher anywhere, and the application
// reads project-relative paths (`fs.readFile("dist/client/…")`) as it does
// from the project directory in dev. Everything the launcher itself loads,
// the server entry included, resolves from the launcher's module URL, never
// from the working directory, so the move only affects the application's own
// relative reads and the child processes it spawns, which inherit it.
try {
  process.chdir(
    path.join(
      launcherDir,
      "app",
      ...(__AMPLIFY_APP_CWD__ ? __AMPLIFY_APP_CWD__.split("/") : []),
    ),
  );
} catch {
  // Without the directory, the platform's working directory stays in effect.
  // The module-relative entry still loads.
}

try {
  await startProxy(config);
} catch (err) {
  process.stderr.write(
    `[nodejs] Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
}

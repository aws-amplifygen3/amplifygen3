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
declare const __AMPLIFY_APP_DIR__: string;

const config: ProxyConfig = {
  serverEntry: __AMPLIFY_SERVER_ENTRY__,
  moduleSystem: __AMPLIFY_MODULE_SYSTEM__,
  envMapping: { host: "HOST", port: "PORT" },
  // Only set when absent: a value supplied by the platform or the customer
  // is preserved exactly, including an empty string.
  extraEnv:
    process.env.NODE_ENV === undefined ? { NODE_ENV: "production" } : undefined,
  logPrefix: "[nodejs]",
};

restoreForwardedHost();

try {
  // The platform starts the launcher in the compute root, but the app is a copy
  // of the project root under the app directory. Run from there so cwd-relative
  // paths resolve as under `node <entry>` and as the dependency trace resolved
  // them. Entry loading uses import.meta.url, not cwd.
  process.chdir(`${import.meta.dirname}/${__AMPLIFY_APP_DIR__}`);
  await startProxy(config);
} catch (err) {
  process.stderr.write(
    `[nodejs] Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
}

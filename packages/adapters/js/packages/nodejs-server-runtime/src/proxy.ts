import type { ProxyConfig } from "./proxy-config.js";
import { parseEndpoint } from "./parse-endpoint.js";
import { loadServerEntry } from "./loader.js";

/**
 * Single startup function for all framework adapters.
 *
 * Cold-start ordering matters: a hosting runtime may probe the public port
 * almost immediately after launching the process. The framework's listen()
 * call fires inside its own module evaluation, triggered by
 * `await loadServerEntry(...)`, so anything parsed, linked, or executed
 * before that `await` delays listen() and can surface as `ECONNREFUSED`.
 *
 * Two things keep the time-to-listen minimal:
 *
 * 1. Function body order: parseEndpoint + env vars, then `await
 *    loadServerEntry`, then everything else.
 *
 * 2. Module graph shape of the BUNDLED entrypoint file. Esbuild bundles
 *    top-level imports into a single file, and Node must parse and link
 *    that file's entire top-level module graph before any function body
 *    runs. Static imports of `waitForReady`, `gracefulShutdown`,
 *    `node:http`, `log`, or `parseTimeout` here would all be parsed before
 *    startProxy's body begins.
 *
 * To keep the bundle shallow, everything that runs AFTER listen() lives
 * in `./lifecycle.js` and is dynamic-imported. Esbuild treats dynamic
 * imports as code-split boundaries, so lifecycle.js and its transitive
 * imports (node:http, signal handlers, etc.) stay out of the main
 * entrypoint bundle.
 *
 * The same function serves CJS and ESM server entries. The CJS path is
 * synchronous inside loadServerEntry (require blocks until listen() has
 * fired); the ESM path is async but reaches listen() during the awaited
 * module evaluation. Both are safe.
 */
export async function startProxy(config: ProxyConfig): Promise<void> {
  // Installed synchronously, before ANY framework code runs. A SIGTERM can
  // arrive at any point in the process lifecycle, including while the
  // framework is still initializing inside `loadServerEntry` below. With no
  // JS-level handler installed, SIGTERM's default disposition terminates the
  // process with exit code 143 (128 + 15), which hosting runtimes typically
  // report as an unclean shutdown. Exiting 0 keeps an init-window shutdown
  // clean. This handler adds no imports, so it does not affect the
  // cold-start ordering documented above. runPostListenLifecycle replaces it
  // with the draining gracefulShutdown once the server is up.
  const earlySigtermExit = (): void => {
    process.exit(0);
  };
  // `on`, not `once`: a `once` handler is removed after the first SIGTERM,
  // restoring the default disposition, so a repeated SIGTERM would terminate
  // the process with exit 143. Repeat invocations just call process.exit(0)
  // again, which is a no-op once exiting.
  process.on("SIGTERM", earlySigtermExit);

  const { host, port } = parseEndpoint(process.env.AWS_LAMBDA_HTTP_ENDPOINT);

  process.env[config.envMapping.host] = host;
  process.env[config.envMapping.port] = String(port);
  if (config.extraEnv) {
    for (const [key, value] of Object.entries(config.extraEnv)) {
      process.env[key] = value;
    }
  }

  await loadServerEntry(config.serverEntry, config.moduleSystem);

  // listen() has fired (or is firing) inside the above await. Everything
  // below runs after. Dynamic-import keeps it out of the top-level bundle.
  const { runPostListenLifecycle } = await import("./lifecycle.js");
  await runPostListenLifecycle(config, host, port, earlySigtermExit);
}

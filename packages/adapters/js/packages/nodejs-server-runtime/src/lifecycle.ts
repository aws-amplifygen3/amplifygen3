import type { ProxyConfig } from "./proxy-config.js";
import { log } from "./log.js";
import { parseTimeout } from "./parse-timeout.js";
import { waitForReady } from "./health-check.js";
import { gracefulShutdown } from "./shutdown.js";

/**
 * Default SIGTERM grace period. Hosting runtimes force-kill (SIGKILL) a
 * process that has not exited within their shutdown window after SIGTERM,
 * so the process must exit 0 before that window closes for the shutdown to
 * count as clean. 500 ms leaves margin for event-loop lag while still
 * letting fast in-flight responses finish. Overridable per deployment via
 * the SHUTDOWN_GRACE_PERIOD_MS env var; values at or above the runtime's
 * kill window only convert clean exits into SIGKILLs.
 */
const DEFAULT_SHUTDOWN_GRACE_PERIOD_MS = 500;

/**
 * Post-listen() lifecycle: signal handlers, readiness polling, logs.
 *
 * Lives in its own module so it can be dynamic-imported from proxy.ts.
 * That keeps it (and its transitive imports of node:http via
 * health-check.js) out of the main entrypoint bundle, which matters for
 * cold-start race timing. See proxy.ts for the full rationale.
 */
export async function runPostListenLifecycle(
  config: ProxyConfig,
  host: string,
  port: number,
  earlySigtermHandler?: () => void,
): Promise<void> {
  const prefix = config.logPrefix ?? "[server]";

  const startupTimeoutMs = parseTimeout(
    process.env.STARTUP_TIMEOUT_MS,
    config.healthCheck?.timeoutMs ?? 30_000,
    prefix,
  );
  const gracePeriodMs = parseTimeout(
    process.env.SHUTDOWN_GRACE_PERIOD_MS,
    config.gracePeriodMs ?? DEFAULT_SHUTDOWN_GRACE_PERIOD_MS,
    prefix,
  );

  process.once("uncaughtException", (err) => {
    log(
      "error",
      `Uncaught exception: ${err instanceof Error ? err.stack : err}`,
      prefix,
    );
    process.exit(1);
  });

  process.once("unhandledRejection", (reason) => {
    log(
      "error",
      `Unhandled rejection: ${reason instanceof Error ? reason.stack : reason}`,
      prefix,
    );
    process.exit(1);
  });

  // `on`, not `once`: with `once`, the first SIGTERM removes the listener
  // and restores the default disposition, so a second SIGTERM arriving
  // during the drain window would terminate the process with exit 143.
  // gracefulShutdown is re-entrant: repeat signals are absorbed while the
  // drain runs.
  process.on("SIGTERM", () => gracefulShutdown(gracePeriodMs, prefix));

  // Remove the entrypoint's minimal exit-0 handler (see startProxy) only
  // AFTER the graceful handler is registered, so there is never a window
  // with no SIGTERM handler (a handler-less SIGTERM exits 143).
  if (earlySigtermHandler) {
    process.removeListener("SIGTERM", earlySigtermHandler);
  }

  const healthPath = config.healthCheck?.path ?? "/";

  log(
    "info",
    `Starting server on ${host}:${port} (startupTimeout=${startupTimeoutMs}ms, gracePeriod=${gracePeriodMs}ms)`,
    prefix,
  );

  await waitForReady(host, port, startupTimeoutMs, healthPath);
}

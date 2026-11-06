import { log } from "./log.js";

/** Structural match for Node's http.Server without importing node:http. */
export interface CloseableServer {
  close(callback?: (err?: Error) => void): unknown;
}

const registeredServers = new Set<CloseableServer>();

/**
 * Register a server for `close()` on SIGTERM. Returns an unregister function.
 * Optional — SSR doesn't register (Next owns its listener); middleware does.
 */
export function registerShutdownServer(server: CloseableServer): () => void {
  registeredServers.add(server);
  return () => {
    registeredServers.delete(server);
  };
}

/** True once a shutdown has started; repeat SIGTERMs are absorbed. */
let shuttingDown = false;

/** Test helper: clear the registry. Not exported from index.ts. */
export function _clearRegisteredServers(): void {
  registeredServers.clear();
  shuttingDown = false;
}

/**
 * SIGTERM handler. Calls `close()` on registered servers, then exits after
 * the shorter of: all servers drained, or the grace period. Exits 0 always.
 *
 * When no servers are registered, waits the full grace period (SSR parity).
 *
 * Re-entrant: the SIGTERM listener stays installed (see lifecycle.ts), so a
 * platform that re-signals during the drain window calls this again. The
 * repeat call is a no-op — the first drain's timer/close callbacks keep the
 * process alive and exit 0.
 */
export function gracefulShutdown(gracePeriodMs: number, prefix?: string): void {
  if (shuttingDown) return;
  shuttingDown = true;

  const servers = Array.from(registeredServers);
  registeredServers.clear();

  let exited = false;
  const exit = (reason: "drained" | "timeout" | "error") => {
    if (exited) return;
    exited = true;
    const message =
      reason === "drained"
        ? `Shutdown complete after draining in-flight requests (grace ${gracePeriodMs}ms)`
        : reason === "error"
          ? `Shutdown complete after server close error (grace ${gracePeriodMs}ms)`
          : `Shutdown complete after ${gracePeriodMs}ms grace period`;
    log("info", message, prefix);
    process.exit(0);
  };

  // Hard deadline — exit even if close() hangs.
  const timer = setTimeout(() => exit("timeout"), gracePeriodMs);

  if (servers.length === 0) {
    // No servers registered → timer keeps process alive for the full grace
    // period (legacy SSR behavior). Do NOT unref the timer here.
    return;
  }

  // Servers registered — unref so drain completion can exit early without
  // waiting for the timer.
  if (typeof timer.unref === "function") timer.unref();

  let remaining = servers.length;
  let hadError = false;
  for (const server of servers) {
    try {
      server.close((err) => {
        if (err) {
          hadError = true;
          log("warn", `Error closing server: ${err.message}`, prefix);
        }
        remaining -= 1;
        if (remaining === 0) {
          clearTimeout(timer);
          exit(hadError ? "error" : "drained");
        }
      });
    } catch (err) {
      hadError = true;
      log(
        "warn",
        `close() threw: ${err instanceof Error ? err.message : String(err)}`,
        prefix,
      );
      remaining -= 1;
      if (remaining === 0) {
        clearTimeout(timer);
        exit("error");
      }
    }
  }
}

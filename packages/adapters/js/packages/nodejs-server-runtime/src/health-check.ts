import http from "node:http";

export function waitForReady(
  host: string,
  port: number,
  startupTimeoutMs: number,
  path: string = "/",
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // Wall-clock corrections must not extend or shorten the startup budget.
    const deadline = performance.now() + startupTimeoutMs;
    let settled = false;
    let request: http.ClientRequest | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    function settle(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearTimeout(retryTimer);
      if (error) {
        request?.destroy();
        reject(error);
      } else {
        // Readiness is known on headers; allow the response body to drain.
        request?.setTimeout(0);
        resolve();
      }
    }

    function expire() {
      settle(
        new Error(`Server did not become ready within ${startupTimeoutMs}ms`),
      );
    }

    // A socket timeout is inactivity-based, not a bound on the whole readiness check.
    function checkDeadline() {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        expire();
        return;
      }
      // Avoid overflowing Node's timer when a long timeout is configured.
      deadlineTimer = setTimeout(
        checkDeadline,
        Math.min(remaining, 2_147_483_647),
      );
    }

    function poll() {
      if (settled) return;
      if (performance.now() >= deadline) {
        expire();
        return;
      }

      try {
        const req = http.get({ host, port, path, timeout: 2000 }, (res) => {
          res.resume();
          if (settled || request !== req) return;
          // A response can be dispatched before an overdue timer gets its turn.
          if (performance.now() >= deadline) expire();
          else settle();
        });
        request = req;

        req.on("error", () => {
          if (settled || request !== req) return;
          request = undefined;
          const remaining = deadline - performance.now();
          if (remaining <= 0) expire();
          else retryTimer = setTimeout(poll, Math.min(100, remaining));
        });

        req.on("timeout", () => {
          if (!settled) req.destroy();
        });
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    }

    checkDeadline();
    poll();
  });
}

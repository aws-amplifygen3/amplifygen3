import http from "node:http";

export function waitForReady(
  host: string,
  port: number,
  startupTimeoutMs: number,
  path: string = "/",
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + startupTimeoutMs;
    let settled = false;

    function settle(fn: () => void) {
      if (!settled) {
        settled = true;
        fn();
      }
    }

    function poll() {
      if (Date.now() >= deadline) {
        settle(() =>
          reject(
            new Error(
              `Server did not become ready within ${startupTimeoutMs}ms`,
            ),
          ),
        );
        return;
      }

      const req = http.get({ host, port, path, timeout: 2000 }, (res) => {
        res.resume();
        settle(() => resolve());
      });

      req.on("error", () => {
        if (settled) return;
        if (Date.now() < deadline) {
          setTimeout(poll, 100);
        } else {
          settle(() =>
            reject(
              new Error(
                `Server did not become ready within ${startupTimeoutMs}ms`,
              ),
            ),
          );
        }
      });

      req.on("timeout", () => {
        req.destroy();
      });
    }

    poll();
  });
}

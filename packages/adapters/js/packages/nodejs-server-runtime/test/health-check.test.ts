import http from "node:http";
import { describe, it, expect, afterEach } from "vitest";
import { waitForReady } from "../src/health-check.js";

const TEST_HOST = "127.0.0.1";

function findFreePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.listen(0, TEST_HOST, () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

afterEach(() => {
  // nothing to restore — tests manage their own servers
});

describe("waitForReady", () => {
  it("resolves when server responds with 200", async () => {
    const port = await findFreePort();
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    server.listen(port, TEST_HOST);

    try {
      await expect(
        waitForReady(TEST_HOST, port, 5000),
      ).resolves.toBeUndefined();
    } finally {
      server.close();
    }
  });

  it.each([
    { status: 200, bodyDelayMs: 100 },
    { status: 500, bodyDelayMs: 100 },
    { status: 200, bodyDelayMs: 2200 },
  ])(
    "drains a $status response with a $bodyDelayMs ms body delay after readiness succeeds",
    async ({ status, bodyDelayMs }) => {
      let bodyTimer: ReturnType<typeof setTimeout> | undefined;
      let recordClose!: (result: {
        writableFinished: boolean;
        requestAborted: boolean;
      }) => void;
      const closed = new Promise<{
        writableFinished: boolean;
        requestAborted: boolean;
      }>((resolve) => {
        recordClose = resolve;
      });
      const server = http.createServer((req, res) => {
        let requestAborted = false;
        req.on("aborted", () => {
          requestAborted = true;
        });
        res.on("close", () => {
          clearTimeout(bodyTimer);
          recordClose({
            writableFinished: res.writableFinished,
            requestAborted,
          });
        });
        res.writeHead(status);
        res.write("starting");
        bodyTimer = setTimeout(() => res.end("ready"), bodyDelayMs);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, TEST_HOST, resolve),
      );
      const port = (server.address() as { port: number }).port;

      try {
        // Readiness must resolve on headers, even when the body outlives its budget.
        await waitForReady(TEST_HOST, port, 1000);
        expect(await closed).toEqual({
          writableFinished: true,
          requestAborted: false,
        });
      } finally {
        clearTimeout(bodyTimer);
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("resolves when server responds with 500 (any HTTP status counts)", async () => {
    const port = await findFreePort();
    const server = http.createServer((_req, res) => {
      res.writeHead(500);
      res.end("error");
    });
    server.listen(port, TEST_HOST);

    try {
      await expect(
        waitForReady(TEST_HOST, port, 5000),
      ).resolves.toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("resolves when server responds with 404", async () => {
    const port = await findFreePort();
    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end("not found");
    });
    server.listen(port, TEST_HOST);

    try {
      await expect(
        waitForReady(TEST_HOST, port, 5000),
      ).resolves.toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("retries on connection refused and resolves once server starts", async () => {
    const port = await findFreePort();

    // Start the server after a delay so the first few polls get ECONNREFUSED
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });

    setTimeout(() => {
      server.listen(port, TEST_HOST);
    }, 300);

    try {
      await expect(
        waitForReady(TEST_HOST, port, 5000),
      ).resolves.toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("rejects with timeout error when server never responds", async () => {
    const port = await findFreePort();
    // No server listening — every poll will get ECONNREFUSED

    await expect(waitForReady(TEST_HOST, port, 500)).rejects.toThrow(
      /did not become ready within 500ms/i,
    );
  });

  it("rejects with timeout error when server takes too long to start", async () => {
    const port = await findFreePort();
    // Start server well after the timeout
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });

    const timer = setTimeout(() => {
      server.listen(port, TEST_HOST);
    }, 2000);

    try {
      await expect(waitForReady(TEST_HOST, port, 300)).rejects.toThrow(
        /did not become ready/i,
      );
    } finally {
      clearTimeout(timer);
      server.close();
    }
  });

  // Property 7: Any HTTP response means ready
  // Any HTTP response means ready
  // Any HTTP response means ready
  // Note: HTTP 100 (Continue) is excluded because Node.js http.get treats it as an
  // intermediate response and waits for the final response, causing a hang.
  it(
    "Property 7: resolves for any HTTP status code in [200, 599]",
    { timeout: 30000 },
    async () => {
      const statusCodes = [
        200, 201, 301, 302, 400, 403, 404, 500, 502, 503, 599,
      ];

      for (const statusCode of statusCodes) {
        const port = await findFreePort();
        const server = http.createServer((_req, res) => {
          res.writeHead(statusCode);
          res.end();
        });
        server.listen(port, TEST_HOST);

        try {
          await expect(
            waitForReady(TEST_HOST, port, 5000),
          ).resolves.toBeUndefined();
        } finally {
          server.close();
        }
      }
    },
  );

  // Test for configurable health check path
  it("resolves when server only responds on a custom health check path", async () => {
    const port = await findFreePort();
    const server = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200);
        res.end("ok");
      } else {
        // Destroy the socket for non-health paths to simulate no response
        req.socket.destroy();
      }
    });
    server.listen(port, TEST_HOST);

    try {
      await expect(
        waitForReady(TEST_HOST, port, 5000, "/health"),
      ).resolves.toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("times out when server responds on / but waitForReady polls /health", async () => {
    const port = await findFreePort();
    const server = http.createServer((req, res) => {
      if (req.url === "/") {
        res.writeHead(200);
        res.end("ok");
      } else {
        // Destroy the socket for non-root paths
        req.socket.destroy();
      }
    });
    server.listen(port, TEST_HOST);

    try {
      await expect(
        waitForReady(TEST_HOST, port, 500, "/health"),
      ).rejects.toThrow(/did not become ready/i);
    } finally {
      server.close();
    }
  });

  it("defaults to path '/' when no path is provided", async () => {
    const port = await findFreePort();
    let requestedPath = "";
    const server = http.createServer((req, res) => {
      requestedPath = req.url ?? "";
      res.writeHead(200);
      res.end("ok");
    });
    server.listen(port, TEST_HOST);

    try {
      await waitForReady(TEST_HOST, port, 5000);
      expect(requestedPath).toBe("/");
    } finally {
      server.close();
    }
  });
});

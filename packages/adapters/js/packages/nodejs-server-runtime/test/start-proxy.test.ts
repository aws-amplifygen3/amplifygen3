import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { startProxy } from "../src/proxy.js";
import { _clearRegisteredServers } from "../src/shutdown.js";
import type { ProxyConfig } from "../src/proxy-config.js";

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

// Store original env to restore after each test
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  originalEnv = { ...process.env };
});

afterEach(() => {
  // Restore env vars
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  vi.restoreAllMocks();
  process.removeAllListeners("uncaughtException");
  process.removeAllListeners("unhandledRejection");
  process.removeAllListeners("SIGTERM");
  // Reset gracefulShutdown's module-level shuttingDown flag: tests that
  // emit SIGTERM leave it set, which would make later drains no-op.
  _clearRegisteredServers();
});

describe("startProxy", () => {
  /**
   * Environment variable mapping from ProxyConfig
   */
  describe("Property 9: Environment variable mapping from ProxyConfig", () => {
    it("sets env vars from envMapping.host and envMapping.port", async () => {
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "MY_CUSTOM_HOST", port: "MY_CUSTOM_PORT" },
      };

      try {
        await startProxy(config);
        expect(process.env.MY_CUSTOM_HOST).toBe(TEST_HOST);
        expect(process.env.MY_CUSTOM_PORT).toBe(String(port));
      } finally {
        server.close();
      }
    });

    it("sets extra env vars from extraEnv", async () => {
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "HOSTNAME", port: "PORT" },
        extraEnv: {
          NODE_ENV: "production",
          CUSTOM_VAR: "custom_value",
        },
      };

      try {
        await startProxy(config);
        expect(process.env.NODE_ENV).toBe("production");
        expect(process.env.CUSTOM_VAR).toBe("custom_value");
      } finally {
        server.close();
      }
    });

    it("maps framework-specific env var names correctly (Next.js style)", async () => {
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "cjs",
        envMapping: { host: "HOSTNAME", port: "PORT" },
      };

      try {
        await startProxy(config);
        expect(process.env.HOSTNAME).toBe(TEST_HOST);
        expect(process.env.PORT).toBe(String(port));
      } finally {
        server.close();
      }
    });

    it("maps framework-specific env var names correctly (Nuxt style)", async () => {
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "NITRO_HOST", port: "NITRO_PORT" },
      };

      try {
        await startProxy(config);
        expect(process.env.NITRO_HOST).toBe(TEST_HOST);
        expect(process.env.NITRO_PORT).toBe(String(port));
      } finally {
        server.close();
      }
    });
  });

  describe("full orchestration", () => {
    it("uses configured health check path", async () => {
      const port = await findFreePort();
      let requestedPath = "";
      const server = http.createServer((req, res) => {
        requestedPath = req.url ?? "";
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "HOSTNAME", port: "PORT" },
        healthCheck: { path: "/healthz" },
      };

      try {
        await startProxy(config);
        expect(requestedPath).toBe("/healthz");
      } finally {
        server.close();
      }
    });

    it("uses custom log prefix", async () => {
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "HOSTNAME", port: "PORT" },
        logPrefix: "[next.js]",
      };

      try {
        await startProxy(config);
        const output = stdoutSpy.mock.calls.map((c) => c[0]).join("");
        expect(output).toContain("[next.js]");
      } finally {
        server.close();
      }
    });
  });

  describe("SIGTERM handling", () => {
    /**
     * The host runtime sends SIGTERM at shutdown, at any point in the sandbox
     * lifecycle. A process with no JS-level handler dies to the default
     * disposition (exit 143 = 128 + SIGTERM), which the platform records
     * as a failed shutdown. These tests pin the two-phase handler strategy:
     * a minimal exit-0 handler installed synchronously before framework
     * init, replaced by the draining gracefulShutdown handler once the
     * server is up.
     */
    const fixturesDir = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures",
    );

    it("registers a SIGTERM handler synchronously, before the server entry loads", async () => {
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "HOSTNAME", port: "PORT" },
      };

      const listenersBefore = process.listeners("SIGTERM").length;
      const pending = startProxy(config);
      try {
        // Registration happens in startProxy's synchronous prologue —
        // before the first await, so before any framework code evaluates.
        expect(process.listeners("SIGTERM").length).toBe(listenersBefore + 1);
        await pending;
      } finally {
        server.close();
      }
    });

    it("exits 0 when SIGTERM arrives while the server entry is still loading (init-window spindown)", async () => {
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(() => undefined as never);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: pathToFileURL(path.join(fixturesDir, "slow-entry.mjs"))
          .href,
        moduleSystem: "esm",
        envMapping: { host: "HOSTNAME", port: "PORT" },
      };

      const pending = startProxy(config);
      try {
        // The fixture's module evaluation is still pending — this is the
        // init window. SIGTERM must hit the early handler and exit 0
        // immediately, not fall through to the default disposition (143).
        process.emit("SIGTERM", "SIGTERM");
        expect(exitSpy).toHaveBeenCalledWith(0);
        await pending;
      } finally {
        server.close();
      }
    });

    it("replaces the early handler with graceful shutdown once startup completes", async () => {
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(() => undefined as never);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "HOSTNAME", port: "PORT" },
        gracePeriodMs: 50,
      };

      try {
        await startProxy(config);

        // The early exit-0 handler must be gone; exactly the graceful
        // handler remains (no window with zero handlers, no duplicate).
        expect(process.listeners("SIGTERM").length).toBe(1);

        // The graceful handler holds the process for the grace period
        // rather than exiting synchronously like the early handler.
        process.emit("SIGTERM", "SIGTERM");
        expect(exitSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
      } finally {
        server.close();
      }
    });

    it("survives a second SIGTERM during the drain window (double-signal spindown)", async () => {
      // Regression guard: the graceful handler was registered with
      // process.once, so the FIRST SIGTERM removed the listener and restored
      // the default disposition — a platform re-signal during the drain then
      // killed the process with exit 143, recorded as a failed shutdown.
      // The listener must stay installed and the repeat signal must be
      // absorbed by the re-entrant gracefulShutdown.
      const port = await findFreePort();
      const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
      });
      server.listen(port, TEST_HOST);

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(() => undefined as never);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "HOSTNAME", port: "PORT" },
        gracePeriodMs: 50,
      };

      try {
        await startProxy(config);

        process.emit("SIGTERM", "SIGTERM");
        // The listener must still be installed — with `once` it would now be
        // gone and the next SIGTERM would hit the default disposition.
        expect(process.listeners("SIGTERM").length).toBe(1);
        process.emit("SIGTERM", "SIGTERM");
        expect(process.listeners("SIGTERM").length).toBe(1);

        // Exactly one clean exit from the first drain's deadline.
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
        expect(exitSpy).toHaveBeenCalledTimes(1);
      } finally {
        server.close();
      }
    });
  });

  describe("startup failure", () => {
    it("rejects when server fails to become ready", async () => {
      const port = await findFreePort();
      // No server listening — health check will time out

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "node:path",
        moduleSystem: "esm",
        envMapping: { host: "HOSTNAME", port: "PORT" },
        healthCheck: { timeoutMs: 500 },
      };

      await expect(startProxy(config)).rejects.toThrow(/did not become ready/);
    });

    it("rejects when server entry fails to load", async () => {
      const port = await findFreePort();

      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = `${TEST_HOST}:${port}`;

      const config: ProxyConfig = {
        serverEntry: "./nonexistent-server-entry.js",
        moduleSystem: "cjs",
        envMapping: { host: "HOSTNAME", port: "PORT" },
      };

      await expect(startProxy(config)).rejects.toThrow(
        /Failed to load server entry/,
      );
    });
  });
});

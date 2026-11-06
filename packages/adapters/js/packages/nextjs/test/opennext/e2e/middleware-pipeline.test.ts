/**
 * E2E pipeline test for the middleware compute path.
 *
 * Builds a fixture app with middleware.ts, verifies the bundling artifacts,
 * then spawns the middleware Lambda directly and validates the HTTP shim
 * end-to-end (health probe, x-amplify-middleware-result headers).
 *
 * The hosting emulator can't run SSR + middleware simultaneously (single compute
 * port), so we spawn compute/middleware/index.js directly instead.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  TestPipelineRunner,
  type PipelineConfig,
} from "../../../../../test-utils/e2e";
import { opennextFrameworkConfig } from "../framework-config";

const fixtureBasePath = path.join(__dirname, "..", "fixtures");
const fixturePath = path.join(fixtureBasePath, "middleware-app");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const pipelineConfig: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 180_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: opennextFrameworkConfig,
};

// Must stay in sync with MIDDLEWARE_HEALTH_PATH in createAmplifyBundle.ts and
// middleware-proxy-entrypoint.ts.
const MIDDLEWARE_HEALTH_PATH = "/__amplify_middleware_health";

/** Binds to port 0, reads the OS-assigned port, then closes. */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number } | null;
      if (!addr) return reject(new Error("no address"));
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.once("error", reject);
  });
}

function httpRequest(options: http.RequestOptions): Promise<{
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on("end", () =>
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body,
        }),
      );
    });
    req.on("error", reject);
    req.setTimeout(5_000, () => {
      req.destroy();
      reject(new Error("HTTP request timed out"));
    });
    req.end();
  });
}

/** Polls the middleware health path until it returns 200. */
function waitForPortOpen(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Port ${port} did not open within ${timeoutMs}ms`));
        return;
      }
      const req = http.get(
        {
          host: "127.0.0.1",
          port,
          path: MIDDLEWARE_HEALTH_PATH,
          timeout: 1000,
        },
        (res) => {
          res.resume();
          if (res.statusCode === 200) {
            resolve();
          } else {
            setTimeout(poll, 200);
          }
        },
      );
      req.on("error", () => setTimeout(poll, 200));
      req.on("timeout", () => req.destroy());
    };
    poll();
  });
}

const runner = new TestPipelineRunner(pipelineConfig);

describe("Middleware E2E pipeline", () => {
  let middlewareProcess: ChildProcess | undefined;
  let middlewarePort: number;
  const middlewareDir = path.join(
    fixturePath,
    ".amplify",
    "compute",
    "middleware",
  );

  beforeAll(async () => {
    // Verify the fixture exists (discovery is tolerant; we want a hard fail here).
    expect(fs.existsSync(fixturePath)).toBe(true);

    // 1. Install deps (next, react, …). Reuses the pipeline runner so we
    //    share the same build timeout and error surfacing as other tests.
    const buildRes = await runner.runBuild(fixturePath);
    expect(buildRes.passed, `install failed: ${buildRes.error}`).toBe(true);

    // 2. Run next build + createAmplifyBundle.
    const transformRes = await runner.runTransform(
      fixturePath,
      path.join(fixturePath, ".amplify"),
    );
    expect(transformRes.passed, `transform failed: ${transformRes.error}`).toBe(
      true,
    );
  }, 240_000);

  afterAll(async () => {
    if (middlewareProcess && !middlewareProcess.killed) {
      middlewareProcess.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        middlewareProcess!.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await runner.cleanup(fixturePath, "");
  });

  describe("bundling artifacts", () => {
    it("produces compute/middleware/ with the five expected files", () => {
      expect(fs.existsSync(middlewareDir)).toBe(true);
      const expected = [
        "middleware.mjs",
        "handler.mjs",
        "http-server.mjs",
        "server.mjs",
        "index.js",
      ];
      for (const name of expected) {
        const file = path.join(middlewareDir, name);
        expect(
          fs.existsSync(file),
          `expected ${name} in ${middlewareDir}`,
        ).toBe(true);
      }
    });

    it("declares the middleware compute in deployment-manifest.json", () => {
      const manifestPath = path.join(
        fixturePath,
        ".amplify",
        "deployment-manifest.json",
      );
      expect(fs.existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
      expect(manifest.middleware).toBeDefined();
      expect(manifest.middleware.preCache.computeName).toBe("middleware");
      expect(manifest.compute.middleware).toBeDefined();
      expect(manifest.compute.middleware.entrypoint).toBe("index.js");
    });

    it("server.mjs references the shim, handler, and health path", () => {
      const serverMjs = fs.readFileSync(
        path.join(middlewareDir, "server.mjs"),
        "utf-8",
      );
      expect(serverMjs).toContain("./handler.mjs");
      expect(serverMjs).toContain("./http-server.mjs");
      expect(serverMjs).toContain("createMiddlewareHttpServer");
      expect(serverMjs).toContain("__middlewareHandler");
      expect(serverMjs).toContain(MIDDLEWARE_HEALTH_PATH);
    });
  });

  describe("runtime behaviour", () => {
    beforeAll(async () => {
      middlewarePort = await findFreePort();

      middlewareProcess = spawn("node", ["index.js"], {
        cwd: middlewareDir,
        env: {
          ...process.env,
          AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${middlewarePort}`,
        },
        stdio: ["pipe", "inherit", "inherit"],
      });

      middlewareProcess.on("exit", (code) => {
        // eslint-disable-next-line no-console
        console.log(`[middleware e2e] middleware process exited with ${code}`);
      });

      await waitForPortOpen(middlewarePort, 30_000);
    }, 45_000);

    it("health path short-circuits with 200 and does not invoke middleware", async () => {
      const res = await httpRequest({
        host: "127.0.0.1",
        port: middlewarePort,
        path: MIDDLEWARE_HEALTH_PATH,
        method: "GET",
      });
      expect(res.statusCode).toBe(200);
      // The shim's 200 is pure — no middleware-adapter headers should appear.
      expect(res.headers["x-amplify-middleware-result"]).toBeUndefined();
    });

    it("matcher-matched path returns x-amplify-middleware-result", async () => {
      const res = await httpRequest({
        host: "127.0.0.1",
        port: middlewarePort,
        path: "/mw/anything",
        method: "GET",
      });
      expect(res.headers["x-amplify-middleware-result"]).toBeDefined();
    });

    it("redirect response returns x-amplify-middleware-result", async () => {
      const res = await httpRequest({
        host: "127.0.0.1",
        port: middlewarePort,
        path: "/mw/redirect",
        method: "GET",
      });
      expect(res.headers["x-amplify-middleware-result"]).toBeDefined();
    });

    it("header mutation path returns x-amplify-middleware-result", async () => {
      const res = await httpRequest({
        host: "127.0.0.1",
        port: middlewarePort,
        path: "/mw/header",
        method: "GET",
      });
      expect(res.headers["x-amplify-middleware-result"]).toBeDefined();
    });

    it("cookie mutation path returns x-amplify-middleware-result", async () => {
      const res = await httpRequest({
        host: "127.0.0.1",
        port: middlewarePort,
        path: "/mw/cookie",
        method: "GET",
      });
      expect(res.headers["x-amplify-middleware-result"]).toBeDefined();
    });
  });
});

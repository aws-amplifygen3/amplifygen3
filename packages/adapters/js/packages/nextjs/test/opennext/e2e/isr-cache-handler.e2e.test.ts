/**
 * E2E tests for ISR cache handler via hosting emulator.
 *
 * Builds the ISR fixture app, serves it through the hosting emulator, and verifies
 * HTTP responses for cache tag headers, Cache-Control directives, and
 * in-memory cache disablement.
 *
 * Gate: TEST_E2E=true
 *
 * Requirements: 14.1–14.5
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
const fixturePath = path.join(fixtureBasePath, "isr-app");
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

const runner = new TestPipelineRunner(pipelineConfig);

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

interface HttpResponseWithHeaders {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpGet(url: string): Promise<HttpResponseWithHeaders> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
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
    req.setTimeout(10_000, () => {
      req.destroy();
      reject(new Error("HTTP request timed out"));
    });
  });
}

function waitForHealthy(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() - start > timeoutMs) {
        reject(
          new Error(`Server did not become healthy within ${timeoutMs}ms`),
        );
        return;
      }
      const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        if (res.statusCode !== undefined && res.statusCode < 500) {
          resolve();
        } else {
          setTimeout(poll, 500);
        }
      });
      req.on("error", () => setTimeout(poll, 500));
      req.setTimeout(2000, () => {
        req.destroy();
        setTimeout(poll, 500);
      });
    };
    poll();
  });
}

function findFilesRecursive(dir: string, filename: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findFilesRecursive(fullPath, filename));
    } else if (entry.name === filename) {
      results.push(fullPath);
    }
  }
  return results;
}

describe.skipIf(!process.env.TEST_E2E)("ISR Cache Handler E2E Tests", () => {
  let emulatorProcess: ChildProcess | undefined;
  let port: number;

  beforeAll(async () => {
    expect(fs.existsSync(fixturePath)).toBe(true);

    const buildResult = await runner.runBuild(fixturePath);
    expect(buildResult.passed, `Install failed: ${buildResult.error}`).toBe(
      true,
    );

    const transformResult = await runner.runTransform(
      fixturePath,
      path.join(fixturePath, ".amplify"),
    );
    expect(
      transformResult.passed,
      `Transform failed: ${transformResult.error}`,
    ).toBe(true);

    port = await findFreePort();
    const outputDir = path.join(fixturePath, ".amplify");

    emulatorProcess = spawn(
      "node",
      [emulatorPath, "--output-dir", outputDir, "--port", String(port)],
      {
        cwd: fixturePath,
        stdio: "pipe",
      },
    );

    emulatorProcess.stderr?.on("data", (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) console.error(`[isr-e2e emulator] ${msg}`);
    });

    await waitForHealthy(port, 30_000);
  }, 300_000);

  afterAll(async () => {
    if (emulatorProcess && !emulatorProcess.killed) {
      emulatorProcess.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        emulatorProcess!.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await runner.cleanup(fixturePath, "");
  });

  describe("ISR page responses", () => {
    it("ISR page is served successfully with 200 status", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}/`);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("ISR Home Page");
    });

    it("includes Cache-Control with s-maxage and stale-while-revalidate", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}/`);
      expect(res.statusCode).toBeLessThan(500);
      const cacheControl = res.headers["cache-control"];
      expect(
        cacheControl,
        "ISR page should include Cache-Control header",
      ).toBeDefined();
      expect(cacheControl).toMatch(/s-maxage/);
      expect(cacheControl).toMatch(/stale-while-revalidate/);
    });

    it("emits x-amplify-cache-tags header from the injected cache handler", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}/`);
      expect(res.statusCode).toBeLessThan(500);
      const cacheTags = res.headers["x-amplify-cache-tags"];
      expect(
        cacheTags,
        "ISR page should include x-amplify-cache-tags header (confirms the standalone server.js config patch is effective and the handler set() runs at runtime)",
      ).toBeDefined();
      expect(typeof cacheTags).toBe("string");
      expect((cacheTags as string).length).toBeGreaterThan(0);
    });
  });

  describe("Non-ISR page responses", () => {
    it("dynamic page does NOT include x-amplify-cache-tags header", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}/dynamic`);
      expect(res.statusCode).toBeLessThan(500);
      const cacheTags = res.headers["x-amplify-cache-tags"];
      expect(
        cacheTags,
        "Dynamic page should NOT include x-amplify-cache-tags header",
      ).toBeUndefined();
    });

    it("dynamic page does NOT have ISR-specific Cache-Control directives", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}/dynamic`);
      expect(res.statusCode).toBeLessThan(500);
      const cacheControl = res.headers["cache-control"] ?? "";
      expect(cacheControl).not.toMatch(/s-maxage/);
      expect(cacheControl).not.toMatch(/stale-while-revalidate/);
    });

    it("dynamic page does NOT include x-next-cache-tags header", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}/dynamic`);
      expect(res.statusCode).toBeLessThan(500);
      const cacheTags = res.headers["x-next-cache-tags"];
      expect(
        cacheTags,
        "Dynamic page should NOT include x-next-cache-tags header",
      ).toBeUndefined();
    });
  });

  describe("In-memory cache disabled", () => {
    it("cacheMaxMemorySize is 0 in the build output configuration", () => {
      const computeDir = path.join(
        fixturePath,
        ".amplify",
        "compute",
        "default",
      );
      const requiredServerFiles = findFilesRecursive(
        computeDir,
        "required-server-files.json",
      );
      expect(
        requiredServerFiles.length,
        "required-server-files.json should exist in compute output",
      ).toBeGreaterThan(0);

      const data = JSON.parse(fs.readFileSync(requiredServerFiles[0], "utf-8"));
      expect(data.config.cacheMaxMemorySize).toBe(0);
    });
  });
});

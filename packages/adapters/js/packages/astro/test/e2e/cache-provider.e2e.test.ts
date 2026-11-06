/**
 * E2E tests for the Astro Amplify cache provider via hosting emulator.
 *
 * Builds the `cache-provider-e2e-app` fixture through the Amplify adapter
 * integration (`npm install` + `astro build`, which runs `amplifyAdapter()`),
 * serves the produced `.amplify` output through the hosting emulator, and
 * asserts both the provider's HTTP-visible response headers and its on-demand
 * invalidation behaviour:
 *
 *   Response headers
 *   - Cached SSR route (`/products/1`, opts in via `Astro.cache.set(...)`)
 *     emits `x-amplify-cache-tags` with sanitized tags (products, product:1) plus
 *     the `astro-path:/products/1` Path_Tag, and a `Cache-Control` directive
 *     with `s-maxage=60` + `stale-while-revalidate=600`.
 *   - An uncached SSR route (`/uncached`) and a statically prerendered route
 *     (`/`) emit neither header.
 *
 *   On-demand invalidation (both dimensions map to a hard ResetCache call)
 *   - `/api/invalidate-tags?tags=...` calls `cache.invalidate({ tags })` →
 *     POST /test/runtime/reset-cache carrying the deployment identity
 *     (AppName/EnvironmentName/DeploymentId) + CacheTags.
 *   - `/api/invalidate-path?path=...` calls `cache.invalidate({ path })` →
 *     POST /test/runtime/reset-cache carrying the deployment identity + the
 *     `astro-path:{path}` Path_Tag.
 *
 * The provider-emitted `x-amplify-cache-tags` / edge cache-control headers are
 * observable on the compute-origin response (the layer the emulator IS);
 * The edge cache strips them only before the browser client, which is not part of
 * the emulator. These assertions therefore run at exactly the layer where the
 * headers ARE observable, mirroring how the edge cache reads the origin response.
 *
 * Gate: TEST_E2E=true. The suite is doubly gated — the vitest config only
 * includes `test/e2e/**` when TEST_E2E=true, and `describe.skipIf` ensures the
 * suite skips cleanly if the file is ever collected otherwise — so the default
 * `vitest run` is unaffected.
 *
 * Mirrors `packages/nextjs/test/e2e/cache-handler.e2e.test.ts` and
 * `packages/nextjs/test/opennext/e2e/isr-cache-handler.e2e.test.ts` (TestPipelineRunner,
 * astroFrameworkConfig, emulator lifecycle, header-capturing httpGet, cached vs
 * uncached vs static assertions) plus
 * `packages/nextjs/test/opennext/e2e/isr-reset-cache.e2e.test.ts` (mock data-plane
 * server recording requests + responding 202, emulator spawned with
 * AMPLIFY_DP_BASE_URL / identity env vars).
 *
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  TestPipelineRunner,
  type PipelineConfig,
} from "../../../../test-utils/e2e";
import { astroFrameworkConfig } from "../framework-config";

const fixtureBasePath = path.join(__dirname, "fixtures");
const fixturePath = path.join(fixtureBasePath, "cache-provider-e2e-app");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const pipelineConfig: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 180_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: astroFrameworkConfig,
};

const runner = new TestPipelineRunner(pipelineConfig);

const CACHED_ROUTE = "/products/1";
const UNCACHED_ROUTE = "/uncached";
const STATIC_ROUTE = "/";
const EXPECTED_TAGS = ["products", "product:1"];
const EXPECTED_PATH_TAG = `astro-path:${CACHED_ROUTE}`;

const AMPLIFY_CACHE_TAGS_HEADER = "x-amplify-cache-tags";
const CACHE_TAG_PATTERN = /^[a-zA-Z0-9_.:=~/+@!$&()*-]+$/;

// Data-plane API path the provider POSTs to (relative to AMPLIFY_DP_BASE_URL).
// Both cache.invalidate({ tags }) and cache.invalidate({ path }) map to a hard
// ResetCache call. With AMPLIFY_DP_BASE_URL=http://127.0.0.1:<mock>/test the mock
// server records requests at /test/runtime/reset-cache.
const RESET_CACHE_PATH = "/runtime/reset-cache";

// Deployment identity passed to the emulator; the provider echoes these into
// every data-plane invalidation request body.
const IDENTITY = {
  AMPLIFY_PROJECT_NAME: "test-project",
  AMPLIFY_ENVIRONMENT_NAME: "main",
  AMPLIFY_CP_DEPLOYMENT_ID: "dep-test-123",
} as const;

const INVALIDATE_TAGS = ["products", "product:1"];
const INVALIDATE_TAGS_ROUTE = `/api/invalidate-tags?tags=${INVALIDATE_TAGS.join(",")}`;
const INVALIDATE_PATH = "/products/1";
const INVALIDATE_PATH_ROUTE = `/api/invalidate-path?path=${INVALIDATE_PATH}`;
const INVALIDATE_PATH_EXPECTED_TAG = `astro-path:${INVALIDATE_PATH}`;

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

/**
 * Waits for a spawned child process to exit, resolving after `timeoutMs` even
 * if the exit event never fires. Uses a minimal structural type for the exit
 * subscription so the wait does not depend on `@types/node`'s ChildProcess ⇆
 * EventEmitter inheritance resolving (the workspace resolves multiple
 * `@types/node` copies, which can drop the inherited event methods).
 */
function waitForProcessExit(
  proc: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  const emitter = proc as unknown as {
    once(event: "exit", listener: () => void): void;
  };
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    emitter.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function parseTags(headerValue: string | undefined): string[] {
  if (!headerValue) return [];
  return headerValue
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

function hasEdgeCacheControlDirective(
  cacheControl: string | undefined,
): boolean {
  if (!cacheControl) return false;
  const value = cacheControl.toLowerCase();
  return (
    value.includes("s-maxage=") || value.includes("stale-while-revalidate=")
  );
}

interface RecordedRequest {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

/**
 * Invalidation is dispatched fire-and-forget from the provider, so the captured
 * data-plane request may arrive shortly after the endpoint responds. Poll the
 * supplied predicate until it yields matching requests or the timeout lapses.
 */
async function pollForRequests(
  select: () => RecordedRequest[],
  timeoutMs = 10_000,
  intervalMs = 100,
): Promise<RecordedRequest[]> {
  const start = Date.now();
  for (;;) {
    const captured = select();
    if (captured.length > 0) return captured;
    if (Date.now() - start > timeoutMs) return captured;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

describe.skipIf(!process.env.TEST_E2E)("Astro Cache Provider E2E Tests", () => {
  let emulatorProcess: ChildProcess | undefined;
  let port: number;
  let mockServer: http.Server;
  let mockPort: number;
  const recordedRequests: RecordedRequest[] = [];

  const purgeRequests = (): RecordedRequest[] =>
    recordedRequests.filter((r) =>
      r.url.split("?")[0].endsWith(RESET_CACHE_PATH),
    );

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

    // Mock data-plane server: records every request and responds 202 so the
    // provider's fire-and-forget invalidation POSTs resolve cleanly.
    mockPort = await findFreePort();
    mockServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        let parsed: Record<string, unknown> | undefined;
        try {
          parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        } catch {
          parsed = undefined;
        }
        recordedRequests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          body: parsed,
        });
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "accepted" }));
      });
    });
    await new Promise<void>((resolve) =>
      mockServer.listen(mockPort, "127.0.0.1", resolve),
    );

    port = await findFreePort();
    const outputDir = path.join(fixturePath, ".amplify");

    emulatorProcess = spawn(
      "node",
      [emulatorPath, "--output-dir", outputDir, "--port", String(port)],
      {
        cwd: fixturePath,
        stdio: "pipe",
        env: {
          ...process.env,
          AMPLIFY_DP_BASE_URL: `http://127.0.0.1:${mockPort}/test`,
          ...IDENTITY,
        },
      },
    );

    emulatorProcess.stderr?.on("data", (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) console.error(`[cache-provider-e2e emulator] ${msg}`);
    });

    await waitForHealthy(port, 30_000);
  }, 300_000);

  afterAll(async () => {
    if (emulatorProcess && !emulatorProcess.killed) {
      emulatorProcess.kill("SIGTERM");
      await waitForProcessExit(emulatorProcess, 3000);
    }
    mockServer?.close();
    await runner.cleanup(fixturePath, "");
  });

  describe("Cached SSR route responses", () => {
    it("serves the cached route successfully", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}${CACHED_ROUTE}`);
      expect(res.statusCode).toBeLessThan(500);
      expect(res.body).toContain("Product 1");
    });

    it("emits x-amplify-cache-tags with sanitized tags + astro-path Path_Tag", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}${CACHED_ROUTE}`);
      expect(res.statusCode).toBeLessThan(500);

      const header = res.headers[AMPLIFY_CACHE_TAGS_HEADER] as
        string | undefined;
      expect(
        header,
        "Cached route should include x-amplify-cache-tags (confirms the " +
          "configured cache provider setHeaders() runs at runtime)",
      ).toBeDefined();
      // Comma-joined with no surrounding spaces.
      expect(header).not.toMatch(/,\s/);

      const tags = parseTags(header);
      for (const tag of EXPECTED_TAGS) {
        expect(tags).toContain(tag);
      }
      expect(tags).toContain(EXPECTED_PATH_TAG);

      expect(tags.length).toBeGreaterThan(0);
      expect(tags.length).toBeLessThanOrEqual(128);
      for (const tag of tags) {
        expect(tag).toMatch(CACHE_TAG_PATTERN);
      }
    });

    it("emits Cache-Control with s-maxage and stale-while-revalidate", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}${CACHED_ROUTE}`);
      expect(res.statusCode).toBeLessThan(500);

      const cacheControl = res.headers["cache-control"] as string | undefined;
      expect(
        cacheControl,
        "Cached route should include a Cache-Control header",
      ).toBeDefined();
      expect(cacheControl).toMatch(/s-maxage=60/);
      expect(cacheControl).toMatch(/stale-while-revalidate=600/);
    });
  });

  describe("Uncached SSR route responses", () => {
    it("does NOT emit x-amplify-cache-tags", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}${UNCACHED_ROUTE}`);
      expect(res.statusCode).toBeLessThan(500);
      expect(
        res.headers[AMPLIFY_CACHE_TAGS_HEADER],
        "Uncached SSR route should NOT include x-amplify-cache-tags",
      ).toBeUndefined();
    });

    it("does NOT emit the edge Cache-Control directive", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}${UNCACHED_ROUTE}`);
      expect(res.statusCode).toBeLessThan(500);
      expect(
        hasEdgeCacheControlDirective(
          res.headers["cache-control"] as string | undefined,
        ),
      ).toBe(false);
    });
  });

  describe("Static prerendered route responses", () => {
    it("does NOT emit x-amplify-cache-tags", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}${STATIC_ROUTE}`);
      expect(res.statusCode).toBeLessThan(500);
      expect(
        res.headers[AMPLIFY_CACHE_TAGS_HEADER],
        "Static prerendered route should NOT include x-amplify-cache-tags",
      ).toBeUndefined();
    });

    it("does NOT emit the edge Cache-Control directive", async () => {
      const res = await httpGet(`http://127.0.0.1:${port}${STATIC_ROUTE}`);
      expect(res.statusCode).toBeLessThan(500);
      expect(
        hasEdgeCacheControlDirective(
          res.headers["cache-control"] as string | undefined,
        ),
      ).toBe(false);
    });
  });

  describe("On-demand invalidation", () => {
    it("maps cache.invalidate({ tags }) to a ResetCache POST carrying the deployment identity", async () => {
      recordedRequests.length = 0;

      const res = await httpGet(
        `http://127.0.0.1:${port}${INVALIDATE_TAGS_ROUTE}`,
      );
      expect(res.statusCode).toBe(200);

      const requests = await pollForRequests(purgeRequests);
      expect(requests.length).toBeGreaterThanOrEqual(1);

      const request = requests[requests.length - 1];
      expect(request.method).toBe("POST");

      const body = request.body ?? {};
      const cacheTags = body.CacheTags as string[] | undefined;
      expect(Array.isArray(cacheTags)).toBe(true);
      for (const tag of INVALIDATE_TAGS) {
        expect(cacheTags).toContain(tag);
      }

      expect(body.AppName).toBe(IDENTITY.AMPLIFY_PROJECT_NAME);
      expect(body.EnvironmentName).toBe(IDENTITY.AMPLIFY_ENVIRONMENT_NAME);
      expect(body.DeploymentId).toBe(IDENTITY.AMPLIFY_CP_DEPLOYMENT_ID);
    });

    it("maps cache.invalidate({ path }) to a ResetCache POST carrying the deployment identity", async () => {
      recordedRequests.length = 0;

      const res = await httpGet(
        `http://127.0.0.1:${port}${INVALIDATE_PATH_ROUTE}`,
      );
      expect(res.statusCode).toBe(200);

      const requests = await pollForRequests(purgeRequests);
      expect(requests.length).toBeGreaterThanOrEqual(1);

      const request = requests[requests.length - 1];
      expect(request.method).toBe("POST");

      const body = request.body ?? {};
      expect(body.CacheTags).toEqual([INVALIDATE_PATH_EXPECTED_TAG]);

      expect(body.AppName).toBe(IDENTITY.AMPLIFY_PROJECT_NAME);
      expect(body.EnvironmentName).toBe(IDENTITY.AMPLIFY_ENVIRONMENT_NAME);
      expect(body.DeploymentId).toBe(IDENTITY.AMPLIFY_CP_DEPLOYMENT_ID);
    });
  });
});

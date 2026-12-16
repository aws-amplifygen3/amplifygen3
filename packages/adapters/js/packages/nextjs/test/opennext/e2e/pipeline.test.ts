/**
 * E2E pipeline tests for the OpenNext adapter.
 * Discovers all fixtures, builds them via opennext, then runs the hosting emulator
 * to verify each app is servable.
 */

import * as path from "path";
import { spawn, ChildProcess } from "child_process";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

import {
  TestPipelineRunner,
  TempDirManager,
  PipelineConfig,
  httpGet,
  httpPost,
  waitForServer,
  startEmulator,
  request,
  type RunningEmulator,
} from "../../../../../test-utils/e2e";
import { opennextFrameworkConfig } from "../framework-config";

const fixtureBasePath = path.join(__dirname, "..", "fixtures");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const config: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 120_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: opennextFrameworkConfig,
};

const runner = new TestPipelineRunner(config);
const tempDirManager = new TempDirManager();

const createdTempDirs: string[] = [];
const usedFixturePaths: string[] = [];

afterAll(async () => {
  for (const dir of createdTempDirs) await tempDirManager.cleanup(dir);
  for (const fp of usedFixturePaths) await runner.cleanup(fp, "");
});

const fixtures = runner.discoverFixtures();

// The middleware fixture has a dedicated E2E test (middleware-pipeline.test.ts)
// that runs the same install + transform plus targeted HTTP assertions
// against the middleware compute. Skip it here to avoid doubling the build.
const sharedFixtures = fixtures.filter(
  (f) => path.basename(f) !== "middleware-app",
);

describe("Pipeline Integration Tests", () => {
  it("should discover at least one fixture", () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  for (const fixturePath of sharedFixtures) {
    const name = path.basename(fixturePath);

    describe(`${name}`, () => {
      it("should install dependencies", async () => {
        usedFixturePaths.push(fixturePath);
        const t = await tempDirManager.create(`${name}-`);
        createdTempDirs.push(t);

        const r = await runner.runBuild(fixturePath);
        expect(r.passed).toBe(true);
      });

      it("should build and transform via opennext", async () => {
        const r = await runner.runTransform(
          fixturePath,
          path.join(fixturePath, ".amplify"),
        );
        expect(r.passed).toBe(true);
      });

      it("should serve the app through the emulator", async () => {
        const r = await runner.runEmulator(fixturePath);
        expect(r.passed).toBe(true);
        expect(r.details?.statusCode).toBeDefined();
      });
    });
  }
});

describe("HTTP Route Assertions", () => {
  const appRouterFixture = fixtures.find(
    (f) => path.basename(f) === "app-router",
  );

  if (appRouterFixture) {
    const PORT = 8086;
    let emulatorProcess: ChildProcess;

    beforeAll(async () => {
      const outputDir = path.join(appRouterFixture, ".amplify");
      emulatorProcess = spawn(
        "node",
        [emulatorPath, "--output-dir", outputDir, "--port", String(PORT)],
        {
          cwd: appRouterFixture,
          stdio: "pipe",
        },
      );
      await waitForServer(PORT, 30_000);
    }, 60_000);

    afterAll(async () => {
      if (emulatorProcess && !emulatorProcess.killed) {
        emulatorProcess.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          emulatorProcess.on("exit", () => resolve());
          setTimeout(resolve, 3000);
        });
      }
    });

    describe("API handlers", () => {
      it("GET /api/hello returns JSON with message", async () => {
        const res = await httpGet(`http://localhost:${PORT}/api/hello`);
        expect(res.statusCode).toBe(200);
        const json = JSON.parse(res.body);
        expect(json.message).toBe("hello");
      });

      it("POST /api/hello echoes the request body", async () => {
        const res = await httpPost(`http://localhost:${PORT}/api/hello`, {
          test: true,
        });
        expect(res.statusCode).toBe(201);
        const json = JSON.parse(res.body);
        expect(json.echo).toEqual({ test: true });
      });

      it("GET /api/users returns a JSON array", async () => {
        const res = await httpGet(`http://localhost:${PORT}/api/users`);
        expect(res.statusCode).toBe(200);
        const json = JSON.parse(res.body);
        expect(Array.isArray(json)).toBe(true);
        expect(json.length).toBeGreaterThan(0);
      });

      it("GET /api/users?limit=1 respects query params", async () => {
        const res = await httpGet(`http://localhost:${PORT}/api/users?limit=1`);
        expect(res.statusCode).toBe(200);
        const json = JSON.parse(res.body);
        expect(json).toHaveLength(1);
      });
    });

    describe("SSR", () => {
      it("/ returns server-rendered HTML with actual content", async () => {
        const res = await httpGet(`http://localhost:${PORT}/`);
        expect(res.statusCode).toBeLessThan(500);
        expect(res.body).toContain("Home");
        expect(res.body).toContain("Server rendered content");
      });

      it("/ contains RSC flight data", async () => {
        const res = await httpGet(`http://localhost:${PORT}/`);
        expect(res.body).toMatch(/<script[^>]*>/);
      });

      it("/blog/test-post returns dynamic SSR content", async () => {
        const res = await httpGet(`http://localhost:${PORT}/blog/test-post`);
        expect(res.statusCode).toBeLessThan(500);
        expect(res.body).toContain("test-post");
      });

      it("/ contains Suspense-resolved or fallback content", async () => {
        const res = await httpGet(`http://localhost:${PORT}/`);
        const hasFallback = res.body.includes("Loading...");
        const hasResolved = res.body.includes("Rendered at:");
        expect(hasFallback || hasResolved).toBe(true);
      });
    });

    describe("Server Actions", () => {
      it("/actions page renders with form", async () => {
        const res = await httpGet(`http://localhost:${PORT}/actions`);
        expect(res.statusCode).toBeLessThan(500);
        expect(res.body).toContain("Actions page rendered");
        expect(res.body).toContain("<form");
      });

      it("/actions page contains server action reference", async () => {
        const res = await httpGet(`http://localhost:${PORT}/actions`);
        expect(res.body).toMatch(/action="[^"]*"|formAction|__next_f/);
      });
    });
  }
});

describe("Redirects with path params (Next.js 15)", () => {
  const fixture = fixtures.find(
    (f) => path.basename(f) === "integration-test-fixture",
  );

  if (fixture) {
    let emulator: RunningEmulator;

    beforeAll(async () => {
      emulator = await startEmulator({
        emulatorPath,
        outputDir: path.join(fixture, ".amplify"),
        cwd: fixture,
        logPrefix: "redirect-params",
      });
    }, 60_000);

    afterAll(async () => {
      await emulator?.stop();
    });

    it.each([
      ["/old-products/42", 308, "/products/42"],
      ["/catalog/7", 307, "/products/7"],
      ["/item/9", 301, "/products/9?from=9"],
    ])("%s answers %i with Location %s", async (url, status, location) => {
      const res = await request(`${emulator.baseUrl}${url}`);
      expect(res.statusCode).toBe(status);
      expect(res.headers.location).toBe(location);
    });
  }
});

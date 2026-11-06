/**
 * E2E pipeline tests for the Astro adapter.
 * Discovers all fixtures, installs deps, runs `astro build`, then transforms
 * via the adapter and verifies the output.
 */
import * as path from "path";
import * as fs from "fs-extra";
import { describe, it, expect, afterAll } from "vitest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";

import {
  TestPipelineRunner,
  TempDirManager,
  PipelineConfig,
} from "../../../../test-utils/e2e";
import { astroFrameworkConfig } from "../framework-config";

const fixtureBasePath = path.join(__dirname, "..", "fixtures");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const config: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 120_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: astroFrameworkConfig,
};

const runner = new TestPipelineRunner(config);
const tempDirManager = new TempDirManager();

const createdTempDirs: string[] = [];

afterAll(async () => {
  for (const dir of createdTempDirs) await tempDirManager.cleanup(dir);
});

const fixtures = runner.discoverFixtures();
const workDirs = new Map<string, string>();

// Integration fixtures use `file:` references that break when copied to temp dirs.
// They are tested separately via the integration-adapter-api.test.ts unit tests
// and can be tested in-place with `npm run test:integration`.
const integrationFixtures = new Set(["integration-app"]);
const e2eFixtures = fixtures.filter(
  (f) => !integrationFixtures.has(path.basename(f)),
);

// Fixtures that are expected to produce _astro hashed asset routes
const fixturesWithAstroRoute = new Set([
  "hybrid-styled-app",
  "integration-app",
]);

// Fixtures that use server rendering and should have node_modules in compute
const hybridFixtures = new Set([
  "hybrid-app",
  "hybrid-styled-app",
  "integration-app",
]);

describe("Astro E2E Pipeline Tests", () => {
  it("should discover at least one fixture", () => {
    expect(e2eFixtures.length).toBeGreaterThan(0);
  });

  for (const fixturePath of e2eFixtures) {
    const name = path.basename(fixturePath);

    describe(`${name}`, () => {
      it("should install dependencies and build", async () => {
        const workDir = await tempDirManager.create(`${name}-`);
        createdTempDirs.push(workDir);
        await fs.copy(fixturePath, workDir);
        workDirs.set(name, workDir);

        const r = await runner.runBuild(workDir);
        expect(r.passed).toBe(true);
      });

      it("should transform via astro adapter", async () => {
        const workDir = workDirs.get(name)!;
        const r = await runner.runTransform(
          workDir,
          path.join(workDir, ".amplify"),
        );
        if (!r.passed) {
          console.error(`Transform failed for ${name}: ${r.error}`);
        }
        expect(r.passed).toBe(true);
      });

      it("should produce a valid hosting manifest", async () => {
        const amplifyDir = path.join(workDirs.get(name)!, ".amplify");
        const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
        expect(await fs.pathExists(manifestPath)).toBe(true);

        const manifest: HostingManifest = await fs.readJson(manifestPath);
        expect(manifest.version).toBe(1);
        expect(() => validateHostingManifest(manifest)).not.toThrow();
      });

      it("should produce static assets directory", async () => {
        const amplifyDir = path.join(workDirs.get(name)!, ".amplify");
        const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
        const manifest: HostingManifest = await fs.readJson(manifestPath);
        expect(manifest.staticAssets).toBe("static");
      });

      it("should have routes in correct order", async () => {
        const amplifyDir = path.join(workDirs.get(name)!, ".amplify");
        const manifest: HostingManifest = await fs.readJson(
          path.join(amplifyDir, "deployment-manifest.json"),
        );
        const routes = manifest.routes;

        // Verify _astro route presence matches fixture expectation
        const hasAstroRoute = routes.some(
          (r: any) => r.source === "^/_astro/.*$",
        );
        expect(hasAstroRoute).toBe(fixturesWithAstroRoute.has(name));
        if (hasAstroRoute) {
          expect(routes[0].source).toBe("^/_astro/.*$");
        }

        // Last route should be catch-all
        const lastRoute = routes[routes.length - 1];
        expect(lastRoute.source).toBe("^/.*$");
      });

      it("should define default compute entry", async () => {
        const amplifyDir = path.join(workDirs.get(name)!, ".amplify");
        const manifest: HostingManifest = await fs.readJson(
          path.join(amplifyDir, "deployment-manifest.json"),
        );
        const compute = manifest.compute["default"];
        expect(compute).toBeDefined();
        expect(compute).toMatchObject({
          runtime: "NodeJs-24.x",
          directory: "compute/default",
          entrypoint: "index.js",
        });
      });

      if (hybridFixtures.has(name)) {
        it("should copy node_modules into compute/default for SSR builds", async () => {
          const amplifyDir = path.join(workDirs.get(name)!, ".amplify");
          const nmDir = path.join(
            amplifyDir,
            "compute",
            "default",
            "node_modules",
          );
          expect(await fs.pathExists(nmDir)).toBe(true);

          const packages = await fs.readdir(nmDir);
          expect(packages.length).toBeGreaterThan(0);
        });

        it("should include required runtime packages in node_modules", async () => {
          const amplifyDir = path.join(workDirs.get(name)!, ".amplify");
          const nmDir = path.join(
            amplifyDir,
            "compute",
            "default",
            "node_modules",
          );

          // These packages are imported by Astro's server chunks at runtime
          const requiredPackages = ["cookie", "send", "mrmime", "zod"];
          for (const pkg of requiredPackages) {
            expect(await fs.pathExists(path.join(nmDir, pkg))).toBe(true);
          }
        });
      } else {
        it("should not have node_modules in compute/default for static builds", async () => {
          const amplifyDir = path.join(workDirs.get(name)!, ".amplify");
          const nmDir = path.join(
            amplifyDir,
            "compute",
            "default",
            "node_modules",
          );
          expect(await fs.pathExists(nmDir)).toBe(false);
        });
      }
    });
  }
});

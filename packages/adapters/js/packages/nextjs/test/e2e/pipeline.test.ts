/**
 * E2E pipeline tests for the nextjs adapter.
 * Discovers all fixtures, installs deps, runs `next build` (which invokes
 * the adapter via adapterPath), then verifies the output.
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
import { nextjsAdapterFrameworkConfig } from "../framework-config";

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
  frameworkConfig: nextjsAdapterFrameworkConfig,
};

const runner = new TestPipelineRunner(config);
const tempDirManager = new TempDirManager();

const createdTempDirs: string[] = [];

afterAll(async () => {
  for (const dir of createdTempDirs) await tempDirManager.cleanup(dir);
});

const fixtures = runner.discoverFixtures();
const workDirs = new Map<string, string>();

// Fixtures that use server rendering (standalone output)
const dynamicFixtures = new Set(["dynamic-app"]);

describe("Next.js >=16.2 Adapter E2E Pipeline Tests", () => {
  it("should discover at least one fixture", () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  for (const fixturePath of fixtures) {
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

      it("should transform via next build + adapter", async () => {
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
        });
      });

      if (dynamicFixtures.has(name)) {
        it("should have compute bundle for dynamic apps", async () => {
          const amplifyDir = path.join(workDirs.get(name)!, ".amplify");
          const computeDir = path.join(amplifyDir, "compute", "default");
          expect(await fs.pathExists(computeDir)).toBe(true);

          const files = await fs.readdir(computeDir);
          expect(files.length).toBeGreaterThan(0);
        });
      }

      it("should serve the app through the emulator", async () => {
        const workDir = workDirs.get(name)!;
        const r = await runner.runEmulator(workDir);
        expect(r.passed).toBe(true);
        expect(r.details?.statusCode).toBeDefined();
      });
    });
  }
});

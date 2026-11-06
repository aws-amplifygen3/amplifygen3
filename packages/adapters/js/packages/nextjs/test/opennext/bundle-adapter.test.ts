/**
 * Integration test for the esbuild bundle adapter.
 *
 * Runs the OpenNext build from dist/bundle/opennext/ (in an isolated copy of
 * dist/bundle/, no parent node_modules) on a scaffolded Next.js app. Excluded from default test runs —
 * invoke with TEST_INTEGRATION=true.
 *
 * Requires network for npm install (scaffolding the fixture app).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs-extra";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { scaffoldFixture, cleanFixture } from "./helpers/scaffold-fixture";

const TIMEOUT = 180_000;

describe("bundle adapter integration", () => {
  const tmpDir = path.join(os.tmpdir(), `bundle-adapter-test-${Date.now()}`);
  const isolatedDir = path.join(tmpDir, "isolated");
  const adapterDir = path.join(isolatedDir, "adapter");
  const bundleDir = path.join(__dirname, "..", "..", "dist", "bundle");
  let appDir: string;
  let manifest: HostingManifest;

  beforeAll(async () => {
    // Scaffold a real Next.js app (requires network for npm install)
    appDir = await scaffoldFixture(tmpDir);

    // Copy bundle to isolated directory (no parent node_modules)
    fs.mkdirSync(isolatedDir, { recursive: true });
    fs.cpSync(bundleDir, adapterDir, { recursive: true, dereference: true });

    // Run the adapter from the isolated bundle on the scaffolded app
    const runFile = path.join(isolatedDir, "run.mjs");
    fs.writeFileSync(
      runFile,
      `import('${adapterDir}/opennext/build.mjs').then(m => m.build('${appDir}'))`,
    );
    execSync(`node ${runFile}`, {
      cwd: appDir,
      stdio: "pipe",
      timeout: TIMEOUT,
    });

    // Read manifest
    const manifestPath = path.join(
      appDir,
      ".amplify",
      "deployment-manifest.json",
    );
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  }, TIMEOUT);

  afterAll(async () => {
    await cleanFixture(tmpDir);
  });

  it("produces valid deployment manifest", () => {
    expect(() => validateHostingManifest(manifest)).not.toThrow();
    expect(manifest.version).toBe(1);
  });

  it("has compute target with correct entrypoint", () => {
    expect(manifest.compute.default).toBeDefined();
    expect(manifest.compute.default.entrypoint).toBe("index.js");
    expect(manifest.compute.default.runtime).toBe("NodeJs-24.x");
    expect(manifest.compute.default.directory).toBe("compute/default");
  });

  it("has static assets directory", () => {
    expect(manifest.staticAssets).toBe("static");
    expect(fs.existsSync(path.join(appDir, ".amplify", "static"))).toBe(true);
  });

  it("has compute bundle with entrypoint and server.js", () => {
    const computeDir = path.join(appDir, ".amplify", "compute", "default");
    expect(fs.existsSync(path.join(computeDir, "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(computeDir, "server.js"))).toBe(true);
  });

  it("has routes including static and compute targets", () => {
    expect(manifest.routes.length).toBeGreaterThan(0);
    const hasStatic = manifest.routes.some(
      (r: { target?: { kind: string } }) => r.target?.kind === "static",
    );
    const hasCompute = manifest.routes.some(
      (r: { target?: { kind: string } }) => r.target?.kind === "compute",
    );
    expect(hasStatic).toBe(true);
    expect(hasCompute).toBe(true);
  });

  it("compute entrypoint starts successfully", () => {
    const computeDir = path.join(appDir, ".amplify", "compute", "default");
    let result: string;
    try {
      result = execSync(`node index.js`, {
        cwd: computeDir,
        stdio: "pipe",
        timeout: 5_000,
      }).toString();
    } catch (e: unknown) {
      const err = e as { stdout?: Buffer; stderr?: Buffer };
      result = (err.stdout?.toString() ?? "") + (err.stderr?.toString() ?? "");
    }
    expect(result).toContain("Ready");
  });
});

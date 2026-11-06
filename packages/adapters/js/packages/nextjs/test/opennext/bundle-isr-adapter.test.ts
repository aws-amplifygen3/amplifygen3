/**
 * Integration test verifying the ISR cache handler is bundled and resolvable
 * when the OpenNext build runs from dist/bundle/opennext/ (the deployed artifact).
 *
 * Regression test for "ISR cache handler source not found": the esbuild bundle
 * previously did not copy isr-cache-handler.cjs into the bundle's runtime/
 * directory, so injectIsrCacheHandler threw at runtime in deployed builds.
 *
 * Scaffolds a pre-16 Next.js app (ISR injection only runs for Next < 16),
 * runs the build from an isolated copy of dist/bundle/, and asserts the
 * handler is copied into the compute output and wired into
 * required-server-files.json.
 *
 * Excluded from default runs — invoke with TEST_INTEGRATION=true.
 * Requires network for npm install.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs-extra";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import { scaffoldFixture, cleanFixture } from "./helpers/scaffold-fixture";

const TIMEOUT = 240_000;
const describeIntegration = process.env.TEST_INTEGRATION
  ? describe
  : describe.skip;

describeIntegration("bundle adapter ISR integration (pre-16)", () => {
  const tmpDir = path.join(os.tmpdir(), `bundle-isr-test-${Date.now()}`);
  const isolatedDir = path.join(tmpDir, "isolated");
  const adapterDir = path.join(isolatedDir, "adapter");
  const bundleDir = path.join(__dirname, "..", "..", "dist", "bundle");
  let appDir: string;

  beforeAll(async () => {
    // Pre-16 Next.js → injectIsrCacheHandler runs.
    appDir = await scaffoldFixture(tmpDir, { nextVersion: "^15.0.0" });

    // Copy the bundle to an isolated dir (no parent node_modules), mirroring
    // how the deployed adapter runs.
    fs.mkdirSync(isolatedDir, { recursive: true });
    fs.cpSync(bundleDir, adapterDir, { recursive: true, dereference: true });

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
  }, TIMEOUT);

  afterAll(async () => {
    await cleanFixture(tmpDir);
  });

  it("copies isr-cache-handler.cjs into the compute output", () => {
    const handlerPath = path.join(
      appDir,
      ".amplify",
      "compute",
      "default",
      ".next",
      "isr-cache-handler.cjs",
    );
    expect(fs.existsSync(handlerPath)).toBe(true);
  });

  it("patches required-server-files.json with the cache handler", () => {
    const requiredServerFilesPath = path.join(
      appDir,
      ".amplify",
      "compute",
      "default",
      ".next",
      "required-server-files.json",
    );
    expect(fs.existsSync(requiredServerFilesPath)).toBe(true);

    const data = JSON.parse(fs.readFileSync(requiredServerFilesPath, "utf8"));
    expect(data.config.cacheHandler).toContain("isr-cache-handler.cjs");
    expect(data.config.cacheMaxMemorySize).toBe(0);
  });
});

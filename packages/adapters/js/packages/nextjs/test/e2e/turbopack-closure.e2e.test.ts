/**
 * Proves the assembled compute bundle contains the Next server closure on a
 * real Next 16.3 Turbopack build — the original regression reproduction.
 *
 * This drives the REAL adapter lifecycle (`adapterPath` in next.config.js, so
 * Next itself calls `onBuildComplete`) instead of `TestPipelineRunner`. The
 * distinction is load-bearing and not interchangeable: Next invokes the adapter
 * hook BEFORE its own `collect-build-traces`, so at hook time
 * `next-server.js.nft.json` is genuinely absent and the adapter must compute it.
 * The pipeline harness runs a COMPLETE build and only then hand-calls the hook,
 * by which point Next has already written that trace — the adapter logs
 * "Accepted native server trace", its tracer never runs, and these assertions
 * would pass on Next's artifact while the adapter's own path stayed unproven.
 *
 * The assertions target the closure itself rather than a file count, bundle
 * size, or bare `.nft.json` existence, because those are exactly the signals
 * that stayed green while a bundle shipped that died in Lambda with
 * "Cannot find module /var/task/node_modules/next/dist/server/next.js".
 */
import { execSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "fs-extra";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";

import { nextBuildCommand } from "../helpers/scaffold-fixture";

const fixturePath = path.join(__dirname, "..", "fixtures", "turbopack-app");
const bundledAdapterPath = path.resolve(
  __dirname,
  "..",
  "..",
  "dist",
  "bundle",
  "adapter.mjs",
);

const STEP_TIMEOUT_MS = 240_000;

function nextConfigWithAdapter(adapterPath: string): string {
  return `/** @type {import('next').NextConfig} */
module.exports = {
  output: "standalone",
  generateBuildId: () => "build-id",
  outputFileTracingRoot: __dirname,
  adapterPath: ${JSON.stringify(adapterPath)},
};
`;
}

describe.skipIf(!process.env.TEST_E2E)(
  "turbopack-app: Next 16.3 server closure",
  () => {
    let appDir: string;
    let distDir: string;
    let computeAppDir: string;

    beforeAll(async () => {
      appDir = await fs.mkdtemp(path.join(os.tmpdir(), "turbopack-closure-"));
      await fs.copy(fixturePath, appDir);
      await fs.writeFile(
        path.join(appDir, "next.config.js"),
        nextConfigWithAdapter(bundledAdapterPath),
      );

      execSync("npm install --no-audit --no-fund", {
        cwd: appDir,
        stdio: "pipe",
        timeout: STEP_TIMEOUT_MS,
      });
      execSync(nextBuildCommand(), {
        cwd: appDir,
        stdio: "pipe",
        timeout: STEP_TIMEOUT_MS,
      });

      distDir = path.join(appDir, ".next");
      computeAppDir = path.join(appDir, ".amplify", "compute", "default");
    }, STEP_TIMEOUT_MS * 2);

    afterAll(async () => {
      if (appDir) await fs.remove(appDir);
    });

    it("should bundle a non-empty next/dist/server/next.js", async () => {
      const nextServer = path.join(
        computeAppDir,
        "node_modules",
        "next",
        "dist",
        "server",
        "next.js",
      );

      expect(
        await fs.pathExists(nextServer),
        `Next server closure missing from the compute bundle: ${nextServer}`,
      ).toBe(true);

      const stat = await fs.stat(nextServer);
      expect(stat.isFile(), `${nextServer} is not a regular file`).toBe(true);
      expect(stat.size, `${nextServer} is empty`).toBeGreaterThan(0);
    });

    it("should bundle next/dist/server/lib/start-server.js", async () => {
      const startServer = path.join(
        computeAppDir,
        "node_modules",
        "next",
        "dist",
        "server",
        "lib",
        "start-server.js",
      );

      expect(
        await fs.pathExists(startServer),
        `Standalone server entrypoint missing from the compute bundle: ${startServer}`,
      ).toBe(true);
    });

    it("should compute a non-empty next-server trace", async () => {
      const tracePath = path.join(distDir, "next-server.js.nft.json");
      expect(await fs.pathExists(tracePath)).toBe(true);

      const trace = await fs.readJson(tracePath);
      expect(
        Array.isArray(trace.files) ? trace.files.length : -1,
        `${tracePath} carries no traced files, so the bundle was assembled from ` +
          "an empty trace (the empty-trace failure mode).",
      ).toBeGreaterThan(0);
    });

    it("should produce a valid deployment manifest", async () => {
      const manifestPath = path.join(
        appDir,
        ".amplify",
        "deployment-manifest.json",
      );
      expect(await fs.pathExists(manifestPath)).toBe(true);

      const manifest: HostingManifest = await fs.readJson(manifestPath);
      expect(manifest.version).toBe(1);
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });
  },
);

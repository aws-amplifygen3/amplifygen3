/**
 * Proves the adapter assembles a Pages Router app on a real Next 16.3 build.
 *
 * Every other fixture in this package is App Router, so the Pages-specific
 * adapter paths shipped without end-to-end coverage: the `ctx.outputs.pages` /
 * `ctx.outputs.pagesApi` route loops in `manifest-generator.ts` and the
 * `serverCjsTransforms` chain in `cache-handler-config.ts` that appends the
 * Pages Router cache-tag wrapper to the generated `server.cjs`.
 *
 * Like `turbopack-closure.e2e.test.ts`, this drives the REAL adapter lifecycle
 * (`adapterPath` in next.config.js, so Next itself calls `onBuildComplete`)
 * rather than `TestPipelineRunner`. The distinction is load-bearing: the harness
 * hand-calls the hook only after a COMPLETE build, by which point Next has
 * already written `next-server.js.nft.json`, so the adapter accepts the native
 * trace and its own tracer never runs. Under the real lifecycle the hook fires
 * BEFORE Next's trace collection and the closure below is one the adapter
 * computed itself.
 *
 * The manifest assertions match compiled route regexes against literal URL
 * paths instead of comparing regex source text, so they assert the routing
 * contract rather than a `path-to-regexp` escaping detail. Routes whose target
 * is not compute are excluded, because the manifest ends with a catch-all
 * `^/.*$` static route that would otherwise make any path appear to match.
 */
import { execSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "fs-extra";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";

import { nextBuildCommand } from "../helpers/scaffold-fixture";

const fixturePath = path.join(__dirname, "..", "fixtures", "pages-app");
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

/**
 * True when the manifest routes a URL path to compute. Compiles each route's
 * regex and tests the literal path, ignoring routes that do not target compute
 * (notably the trailing catch-all, whose target is static).
 */
function hasComputeRouteFor(
  manifest: HostingManifest,
  urlPath: string,
): boolean {
  return manifest.routes.some(
    (route) =>
      route.target?.kind === "compute" &&
      new RegExp(route.source).test(urlPath),
  );
}

describe.skipIf(!process.env.TEST_E2E)(
  "pages-app: Pages Router assembly on Next 16.3",
  () => {
    let appDir: string;
    let computeAppDir: string;

    beforeAll(async () => {
      appDir = await fs.mkdtemp(path.join(os.tmpdir(), "pages-router-"));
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

    it("should produce a valid deployment manifest", async () => {
      const manifest: HostingManifest = await fs.readJson(
        path.join(appDir, ".amplify", "deployment-manifest.json"),
      );

      expect(manifest.version).toBe(1);
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });

    it("should route the Pages API route to compute", async () => {
      const manifest: HostingManifest = await fs.readJson(
        path.join(appDir, ".amplify", "deployment-manifest.json"),
      );

      expect(
        hasComputeRouteFor(manifest, "/api/hello"),
        "No compute route matches /api/hello, so ctx.outputs.pagesApi never " +
          "reached the manifest.",
      ).toBe(true);
    });

    it("should route the getServerSideProps page to compute", async () => {
      const manifest: HostingManifest = await fs.readJson(
        path.join(appDir, ".amplify", "deployment-manifest.json"),
      );

      expect(
        hasComputeRouteFor(manifest, "/ssr"),
        "No compute route matches /ssr, so ctx.outputs.pages never reached the " +
          "manifest.",
      ).toBe(true);
    });

    it("should install the Pages Router cache-tag wrapper in server.cjs", async () => {
      const serverCjsPath = path.join(computeAppDir, "server.cjs");
      expect(await fs.pathExists(serverCjsPath)).toBe(true);

      const serverCjs = await fs.readFile(serverCjsPath, "utf-8");
      expect(
        serverCjs.includes("__amplifyPagesCacheTag"),
        "server.cjs carries no Pages Router cache-tag wrapper, so " +
          "serverCjsTransforms did not run on this build.",
      ).toBe(true);
      expect(
        serverCjs.includes("__amplifyOnDemandPurgeInstalled"),
        "server.cjs carries no Pages Router on-demand purge wrapper.",
      ).toBe(true);
    });
  },
);

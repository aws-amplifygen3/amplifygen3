/**
 * The two entry points must never drift: `packageServer` is `contributeServer`
 * plus manifest authorship and output-directory ownership. Comparing their data
 * for one input is what proves the shared implementation is actually shared.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CONTRIBUTE_TIMEOUT_MS,
  writeDeclaredServerProject,
  writeProjectFile,
  writeStandaloneProject,
} from "../test/support/contribution-fixtures.js";
import { contributeServer } from "./contribute.js";
import { packageServer } from "./index.js";

const STATIC_FRAMEWORK = { name: "Astro", hasServerCompute: false } as const;
const SSR_FRAMEWORK = { name: "Next.js", hasServerCompute: true } as const;

const STATIC_CATCH_ALL: RouteConfiguration = {
  source: "^/.*$",
  target: { kind: "static", cacheControl: "public, max-age=0, s-maxage=3600" },
  fallback: { kind: "static" },
};

let projectRoot: string;
let packagedDir: string;
let contributedDir: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "amplify-parity-"));
  packagedDir = join(projectRoot, "packaged");
  contributedDir = join(projectRoot, "contributed");
  mkdirSync(contributedDir, { recursive: true });
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function readManifest(): {
  routes: RouteConfiguration[];
  compute: Record<string, unknown>;
  staticAssets: string;
} {
  return JSON.parse(
    readFileSync(join(packagedDir, "deployment-manifest.json"), "utf8"),
  );
}

describe("packageServer / contributeServer parity", () => {
  it(
    "produces identical compute and route data for a standalone input",
    async () => {
      writeStandaloneProject(projectRoot);

      const packaged = await packageServer({
        projectRoot,
        outputDir: packagedDir,
      });
      const contribution = await contributeServer({
        projectRoot,
        outputDir: contributedDir,
      });

      expect(contribution.computeNames).toEqual([...packaged.computeNames]);
      expect(contribution.compute).toEqual(readManifest().compute);
      expect(contribution.routes).toEqual(readManifest().routes);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "differs from the packaged manifest only by the caller-owned static catch-all",
    async () => {
      writeDeclaredServerProject(projectRoot);
      writeProjectFile(projectRoot, "dist/index.html", "<html>home</html>");

      await packageServer({
        projectRoot,
        outputDir: packagedDir,
        framework: STATIC_FRAMEWORK,
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
        staticAssetsDir: "dist",
      });
      const contribution = await contributeServer({
        projectRoot,
        outputDir: contributedDir,
        framework: STATIC_FRAMEWORK,
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
      });

      const manifest = readManifest();
      expect(contribution.compute).toEqual(manifest.compute);
      expect(manifest.routes).toEqual([
        ...contribution.routes,
        STATIC_CATCH_ALL,
      ]);
      expect(manifest.staticAssets).toBe("static");
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "agrees on a framework-free static origin fronted by a declared server",
    async () => {
      writeDeclaredServerProject(projectRoot);
      writeProjectFile(projectRoot, "static/index.html", "<html>home</html>");
      const servers = {
        api: { entrypoint: "api/server.js", routes: ["/api"] },
      };

      const packaged = await packageServer({
        projectRoot,
        outputDir: packagedDir,
        servers,
        staticAssetsDir: "static",
      });
      const contribution = await contributeServer({
        projectRoot,
        outputDir: contributedDir,
        servers,
        hasStaticOrigin: true,
      });

      expect(packaged.classification).toBe("static-with-api");

      const manifest = readManifest();
      expect(contribution.compute).toEqual(manifest.compute);
      expect(manifest.routes).toEqual([
        ...contribution.routes,
        STATIC_CATCH_ALL,
      ]);
      expect(manifest.staticAssets).toBe("static");
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "rejects the SSR-plus-declared-server combination from both entry points",
    async () => {
      writeDeclaredServerProject(projectRoot);
      const servers = {
        api: { entrypoint: "api/server.js", routes: ["/api"] },
      };
      const expected =
        /Next\.js server compute and declared server "api".*one application server/s;

      await expect(
        packageServer({
          projectRoot,
          outputDir: packagedDir,
          framework: SSR_FRAMEWORK,
          servers,
        }),
      ).rejects.toThrow(expected);
      await expect(
        contributeServer({
          projectRoot,
          outputDir: contributedDir,
          framework: SSR_FRAMEWORK,
          servers,
        }),
      ).rejects.toThrow(expected);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );
});

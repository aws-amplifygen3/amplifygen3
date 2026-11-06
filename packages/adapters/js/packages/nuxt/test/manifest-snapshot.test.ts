import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { scaffoldFixture, cleanFixture } from "./helpers/scaffold-fixture";

const TIMEOUT = 180_000;

function defineSnapshotTest(
  suiteName: string,
  scaffoldOptions: { nuxtVersion: string },
) {
  describe(`Hosting manifest snapshot (${suiteName})`, () => {
    let tempDir: string;
    let manifestPath: string;
    let resolvedNuxtVersion: string;

    beforeAll(async () => {
      tempDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), `nuxt-snap-${suiteName}-`),
      );
      const appDir = await scaffoldFixture(tempDir, scaffoldOptions);
      manifestPath = path.join(appDir, ".amplify", "deployment-manifest.json");

      // Detect resolved Nuxt version from package-lock.json
      const pkgLock = path.join(appDir, "package-lock.json");
      if (fs.existsSync(pkgLock)) {
        try {
          const lock = JSON.parse(await fsp.readFile(pkgLock, "utf-8"));
          resolvedNuxtVersion =
            lock.packages?.["node_modules/nuxt"]?.version ??
            lock.dependencies?.nuxt?.version ??
            "unknown";
        } catch {
          resolvedNuxtVersion = "unknown";
        }
      } else {
        resolvedNuxtVersion = "unknown";
      }
      // The Amplify Nitro preset emits `.amplify/deployment-manifest.json` during
      // `nuxt build` (run by scaffoldFixture), so no separate build step is
      // needed here.
    }, TIMEOUT);

    afterAll(async () => {
      if (tempDir) await cleanFixture(tempDir);
    });

    it(`should produce a valid manifest structure (nuxt@${scaffoldOptions.nuxtVersion})`, async () => {
      expect(
        fs.existsSync(manifestPath),
        `Manifest not found at ${manifestPath}. The adapter build may have failed for Nuxt ${resolvedNuxtVersion}.`,
      ).toBe(true);

      const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf-8"));

      expect(
        manifest.version,
        `Expected manifest version 1, got ${manifest.version} (nuxt@${resolvedNuxtVersion})`,
      ).toBe(1);
      expect(
        manifest.routes?.length,
        `No routes in manifest (nuxt@${resolvedNuxtVersion}). The adapter may not be compatible with this Nuxt version.`,
      ).toBeGreaterThan(0);
      expect(
        manifest.compute?.default,
        `Missing default compute entry (nuxt@${resolvedNuxtVersion})`,
      ).toBeDefined();
      expect(
        manifest.staticAssets,
        `Missing staticAssets field (nuxt@${resolvedNuxtVersion})`,
      ).toBe("static");

      // Verify critical ordering invariant: catch-all route must be last
      // (first-match-wins semantics).
      const routes = manifest.routes;
      const catchAll = routes.find(
        (r: { source: string }) => r.source === "^(/.*)?$",
      );
      expect(
        catchAll,
        `Catch-all route (^(/.*)?$) must exist in manifest (nuxt@${resolvedNuxtVersion})`,
      ).toBeDefined();
      expect(routes.indexOf(catchAll)).toBe(routes.length - 1);

      // Snapshot the manifest directly — route ordering is deterministic
      // (prerendered pages are sorted by routePath in the generator).
      expect(manifest).toMatchSnapshot();
    });
  });
}

// Nuxt 3.x — current stable, EOL July 2026
defineSnapshotTest("nuxt3", {
  nuxtVersion: "^3.14.0",
});

// Nuxt 4.x — latest major, uses new app/ directory structure by default
defineSnapshotTest("nuxt4", {
  nuxtVersion: "^4.0.0",
});

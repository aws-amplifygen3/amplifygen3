import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { scaffoldFixture, cleanFixture } from "./helpers/scaffold-fixture";

const TIMEOUT = 180_000;

function defineSnapshotTest(
  suiteName: string,
  scaffoldOptions: { svelteKitVersion: string },
) {
  describe(`Hosting manifest snapshot (${suiteName})`, () => {
    let tempDir: string;
    let manifestPath: string;
    let resolvedSvelteKitVersion: string;

    beforeAll(async () => {
      tempDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), `sveltekit-snap-${suiteName}-`),
      );
      const appDir = await scaffoldFixture(tempDir, scaffoldOptions);
      manifestPath = path.join(appDir, ".amplify", "deployment-manifest.json");

      const pkgLock = path.join(appDir, "package-lock.json");
      if (fs.existsSync(pkgLock)) {
        try {
          const lock = JSON.parse(await fsp.readFile(pkgLock, "utf-8"));
          resolvedSvelteKitVersion =
            lock.packages?.["node_modules/@sveltejs/kit"]?.version ??
            lock.dependencies?.["@sveltejs/kit"]?.version ??
            "unknown";
        } catch {
          resolvedSvelteKitVersion = "unknown";
        }
      } else {
        resolvedSvelteKitVersion = "unknown";
      }
      // The Amplify SvelteKit adapter emits `.amplify/deployment-manifest.json`
      // during `vite build` (run by scaffoldFixture), so no separate build
      // step is needed here.
    }, TIMEOUT);

    afterAll(async () => {
      if (tempDir) await cleanFixture(tempDir);
    });

    it(`should produce a valid manifest structure (@sveltejs/kit@${scaffoldOptions.svelteKitVersion})`, async () => {
      expect(
        fs.existsSync(manifestPath),
        `Manifest not found at ${manifestPath}. The adapter build may have failed for SvelteKit ${resolvedSvelteKitVersion}.`,
      ).toBe(true);

      const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf-8"));

      expect(
        manifest.version,
        `Expected manifest version 1, got ${manifest.version} (@sveltejs/kit@${resolvedSvelteKitVersion})`,
      ).toBe(1);
      expect(
        manifest.routes?.length,
        `No routes in manifest (@sveltejs/kit@${resolvedSvelteKitVersion}). The adapter may not be compatible with this SvelteKit version.`,
      ).toBeGreaterThan(0);
      expect(
        manifest.compute?.default,
        `Missing default compute entry (@sveltejs/kit@${resolvedSvelteKitVersion})`,
      ).toBeDefined();
      expect(
        manifest.staticAssets,
        `Missing staticAssets field (@sveltejs/kit@${resolvedSvelteKitVersion})`,
      ).toBe("static");

      // Verify critical ordering invariant: catch-all route must be last
      // (first-match-wins semantics).
      const routes = manifest.routes;
      const catchAll = routes.find(
        (r: { source: string }) => r.source === "^/.*$",
      );
      expect(
        catchAll,
        `Catch-all route (^/.*$) must exist in manifest (@sveltejs/kit@${resolvedSvelteKitVersion})`,
      ).toBeDefined();
      expect(routes.indexOf(catchAll)).toBe(routes.length - 1);

      // Snapshot the manifest directly — route ordering is deterministic
      // (prerendered pages are emitted in a stable order by the generator).
      expect(manifest).toMatchSnapshot();
    });
  });
}

// SvelteKit 2.x — current stable major (adapter peerDependency is ^2.0.0).
defineSnapshotTest("sveltekit2", {
  svelteKitVersion: "^2.0.0",
});

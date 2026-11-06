import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs-extra";
import * as path from "path";
import * as os from "os";
import { scaffoldFixture, cleanFixture } from "./helpers/scaffold-fixture";

const TIMEOUT = 180_000;

function defineSnapshotTest(
  suiteName: string,
  scaffoldOptions: { nextVersion: string; reactVersion: string },
) {
  describe(`Hosting manifest snapshot (${suiteName})`, () => {
    let tempDir: string;
    let manifestPath: string;
    let resolvedNextVersion: string;

    beforeAll(async () => {
      tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), `nextjs-snap-${suiteName}-`),
      );
      const appDir = await scaffoldFixture(tempDir, scaffoldOptions);
      manifestPath = path.join(appDir, ".amplify", "deployment-manifest.json");

      const pkgLock = path.join(appDir, "package-lock.json");
      if (await fs.pathExists(pkgLock)) {
        const lock = await fs.readJson(pkgLock);
        resolvedNextVersion =
          lock.packages?.["node_modules/next"]?.version ??
          lock.dependencies?.next?.version ??
          "unknown";
      } else {
        resolvedNextVersion = "unknown";
      }
    }, TIMEOUT);

    afterAll(async () => {
      if (tempDir) await cleanFixture(tempDir);
    });

    it(`should produce a valid manifest structure (next@${scaffoldOptions.nextVersion})`, async () => {
      expect(
        await fs.pathExists(manifestPath),
        `Manifest not found at ${manifestPath}. The adapter build may have failed for Next.js ${resolvedNextVersion}.`,
      ).toBe(true);

      const manifest = await fs.readJson(manifestPath);

      expect(
        manifest.version,
        `Expected manifest version 1, got ${manifest.version} (next@${resolvedNextVersion})`,
      ).toBe(1);
      expect(
        manifest.routes?.length,
        `No routes in manifest (next@${resolvedNextVersion}). The adapter may not be compatible with this Next.js version.`,
      ).toBeGreaterThan(0);
      expect(
        manifest.compute?.default,
        `Missing default compute entry (next@${resolvedNextVersion})`,
      ).toBeDefined();
      expect(
        manifest.staticAssets,
        `Missing staticAssets field (next@${resolvedNextVersion})`,
      ).toBe("static");

      // Verify critical ordering invariant: catch-all route must be last
      // (first-match-wins semantics).
      const routes = manifest.routes;
      const catchAll = routes.find((r: any) => r.source === "^/.*$");
      if (catchAll) {
        expect(routes.indexOf(catchAll)).toBe(routes.length - 1);
      }

      // Sort routes by source for stable snapshot comparison — route order
      // is not guaranteed deterministic across builds.
      const sorted = {
        ...manifest,
        routes: [...manifest.routes].sort((a: any, b: any) =>
          a.source.localeCompare(b.source),
        ),
      };
      expect(sorted).toMatchSnapshot();
    });
  });
}

// The native Next.js adapter targets Next.js >= 16.2.
defineSnapshotTest("next16", {
  nextVersion: "^16.2.0",
  reactVersion: "^19.0.0",
});

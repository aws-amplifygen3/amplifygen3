/**
 * Isolation integration test for the nuxt esbuild bundle.
 *
 * Copies the bundle to a temp dir with no parent node_modules and
 * verifies that importing build.mjs succeeds without resolution
 * errors. Gated on TEST_INTEGRATION=true because it requires a prior
 * `npm run build` to produce dist/bundle/.
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execSync } from "child_process";

const RUN_INTEGRATION = process.env.TEST_INTEGRATION === "true";
const describeIntegration = RUN_INTEGRATION ? describe : describe.skip;

describeIntegration("nuxt esbuild-bundle isolation", () => {
  it("build.mjs loads from a temp dir with no parent node_modules", () => {
    const bundleDir = path.join(__dirname, "..", "dist", "bundle");
    if (!fs.existsSync(bundleDir)) {
      throw new Error(
        `dist/bundle/ not found at ${bundleDir}. Run \`npm run build\` first.`,
      );
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuxt-isolation-"));
    try {
      const isolatedBundle = path.join(tmpDir, "bundle");
      fs.cpSync(bundleDir, isolatedBundle, {
        recursive: true,
        dereference: true,
      });

      expect(fs.existsSync(path.join(isolatedBundle, "build.mjs"))).toBe(true);
      expect(fs.existsSync(path.join(isolatedBundle, "node_modules"))).toBe(
        true,
      );

      const buildMjs = path.join(isolatedBundle, "build.mjs");
      // The agent's run.mjs wrapper tolerates both named-export and
      // CJS-default-export shapes; mirror that here so the test stays
      // stable regardless of which shape the bundle produces.
      execSync(
        `node -e "import('${buildMjs}').then(m => { const b = m.build ?? m.default?.build; if (typeof b !== 'function') throw new Error('build export missing'); })"`,
        { cwd: tmpDir, stdio: "pipe" },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

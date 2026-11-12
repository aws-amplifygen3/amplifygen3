/**
 * Builds a Next.js app against the PUBLISHED form of this package: the tarball
 * `npm pack` produces (the same bytes `npm publish` sends), installed from a
 * directory outside this repository, named by `adapterPath` the way the README
 * shows. Every other test reaches the adapter through the workspace, where
 * `src/` sits beside `dist/`; the published package has no `src/`, and the
 * tsc output's compute generator used to look there for its runtime
 * templates. This is the test that would have caught that.
 *
 * Network (`npm install` of next and react) and a real `next build`; runs
 * with TEST_INTEGRATION only.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, execSync } from "node:child_process";
import * as fs from "fs-extra";
import * as os from "node:os";
import * as path from "node:path";
import { scaffoldFixture } from "./helpers/scaffold-fixture";

const packageDir = path.resolve(__dirname, "..");
const workspaceRoot = path.resolve(packageDir, "..", "..");

/** `npm pack`'s file name for `@scope/name@version`. */
function tarballName(dir: string): string {
  const pkg = fs.readJsonSync(path.join(dir, "package.json"));
  return `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`;
}

function pack(dir: string, dest: string): string {
  execFileSync(
    "npm",
    ["pack", "--pack-destination", dest, "--silent", "--ignore-scripts"],
    { cwd: dir, stdio: "pipe" },
  );
  const file = path.join(dest, tarballName(dir));
  if (!fs.existsSync(file)) {
    throw new Error(`npm pack did not write ${file}`);
  }
  return file;
}

describe("the published package, installed from its tarball", () => {
  let tempDir: string;
  let appDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "adapter-nextjs-pkg-"));
    const tarballs = path.join(tempDir, "tarballs");
    await fs.ensureDir(tarballs);
    // This package and the two it depends on, packed from their built dist/.
    const files = [
      "packages/deployment-manifest",
      "packages/nodejs-server-runtime",
      "packages/nextjs",
    ].map((rel) => pack(path.join(workspaceRoot, rel), tarballs));

    // Turbopack needs native bindings not every host has; the entry under
    // test is the same either way.
    appDir = await scaffoldFixture(tempDir, {
      bundler: "webpack",
      nextConfigOverride: `/** @type {import('next').NextConfig} */
module.exports = {
  generateBuildId: () => "published-package-build",
  outputFileTracingRoot: __dirname,
  // The README's form: the package by name, resolved from node_modules.
  adapterPath: "@aws-amplifygen3/adapter-nextjs",
};
`,
      // scaffoldFixture installs and builds; the tarballs go in first so the
      // build finds the adapter.
      beforeBuild: (dir) => {
        execFileSync("npm", ["install", "--no-audit", "--no-fund", ...files], {
          cwd: dir,
          stdio: "pipe",
        });
      },
    });
  }, 600_000);

  afterAll(async () => {
    if (tempDir) await fs.remove(tempDir);
  });

  it("installs without a src/ tree", () => {
    const installed = path.join(
      appDir,
      "node_modules",
      "@aws-amplifygen3",
      "adapter-nextjs",
    );
    expect(fs.existsSync(path.join(installed, "dist", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(installed, "src"))).toBe(false);
  });

  it("builds through adapterPath and writes the deployment artifacts", () => {
    const manifest = path.join(appDir, ".amplify", "deployment-manifest.json");
    expect(fs.existsSync(manifest)).toBe(true);
    const computeDir = path.join(appDir, ".amplify", "compute", "default");
    // The compute's entrypoint is bundled from the runtime templates the
    // published package carries beside its bundle.
    expect(fs.existsSync(path.join(computeDir, "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(computeDir, "server.cjs"))).toBe(true);
    expect(
      fs.existsSync(
        path.join(computeDir, ".next", "amplify-cache-handler.cjs"),
      ),
    ).toBe(true);
  });
});

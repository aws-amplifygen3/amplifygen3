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

/** Bytes under `dir`, following no symbolic links. */
function directoryBytes(dir: string): number {
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) bytes += fs.statSync(full).size;
    }
  }
  return bytes;
}

/**
 * The default build command, `npx @aws-amplifygen3/adapter-nextjs`, installs
 * the package into an isolated directory with no Next.js beside it. The bundle
 * vendors its runtime dependencies, so that install must add only the
 * platform-binary packages: a vendored package also listed in `dependencies`
 * is installed a second time, and npm then installs its required peers too
 * (for @opennextjs/aws, a whole second Next.js).
 */
describe("the published package, installed the way npx runs it", () => {
  let tempDir: string;
  let tarball: string;
  let npxEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "adapter-nextjs-npx-"));
    const tarballs = path.join(tempDir, "tarballs");
    await fs.ensureDir(tarballs);
    // This package alone: everything it needs at run time is in the bundle.
    tarball = pack(packageDir, tarballs);
    // A private npm cache, so npx's install is cold and leaves no trace.
    npxEnv = {
      ...process.env,
      npm_config_cache: path.join(tempDir, "npm-cache"),
    };
  }, 600_000);

  afterAll(async () => {
    if (tempDir) await fs.remove(tempDir);
  });

  it("installs into an empty project without Next.js or the vendored packages", async () => {
    const project = path.join(tempDir, "empty");
    await fs.ensureDir(project);
    await fs.writeJson(path.join(project, "package.json"), { private: true });
    execFileSync("npm", ["install", "--no-audit", "--no-fund", tarball], {
      cwd: project,
      env: npxEnv,
      stdio: "pipe",
    });
    const nodeModules = path.join(project, "node_modules");
    for (const absent of [
      "next",
      "react",
      "@opennextjs/aws",
      "@aws-amplifygen3/deployment-manifest",
      "@aws-amplifygen3/nodejs-server-runtime",
      "@vercel/nft",
    ]) {
      expect(fs.existsSync(path.join(nodeModules, absent)), absent).toBe(false);
    }
    expect(fs.existsSync(path.join(nodeModules, "esbuild"))).toBe(true);
    // 517 MB with the duplicate install (x86-64); about 84 MB without it.
    expect(directoryBytes(nodeModules)).toBeLessThan(150 * 1024 * 1024);
  });

  // 16.2+ takes the native adapter; 15.5 takes the OpenNext path, which loads
  // the vendored @opennextjs/aws and its AWS SDK clients.
  it.each([
    { label: "Next.js 16 (native adapter)", nextVersion: "^16.2.0" },
    { label: "Next.js 15.5 (OpenNext path)", nextVersion: "15.5.15" },
  ])(
    "builds a $label app through the adapter-nextjs bin, as `npx` runs it",
    async ({ nextVersion }) => {
      // A plain Next.js app: no adapterPath and no adapter in its dependencies.
      // The build command sets the adapter up itself.
      const appDir = await scaffoldFixture(
        path.join(tempDir, `app-${nextVersion}`),
        {
          nextVersion,
          // Next.js 15 has no --webpack flag; plain `next build` is webpack there.
          bundler: nextVersion.startsWith("15") ? "turbopack" : "webpack",
          nextConfigOverride: `/** @type {import('next').NextConfig} */
module.exports = { outputFileTracingRoot: __dirname };
`,
        },
      );
      await fs.remove(path.join(appDir, ".amplify"));
      execFileSync("npx", ["--yes", "-p", tarball, "adapter-nextjs", "build"], {
        cwd: appDir,
        env: npxEnv,
        stdio: "pipe",
      });
      expect(
        fs.existsSync(
          path.join(appDir, ".amplify", "deployment-manifest.json"),
        ),
      ).toBe(true);
      const computeDir = path.join(appDir, ".amplify", "compute", "default");
      // Both paths write this entrypoint (the native path adds server.cjs, the
      // OpenNext path server.js).
      expect(fs.existsSync(path.join(computeDir, "index.js"))).toBe(true);
      if (nextVersion.startsWith("15")) {
        // OpenNext's ISR overrides (S3 incremental cache, DynamoDB tag cache,
        // SQS revalidation queue) are bundled into the compute from the AWS SDK
        // clients vendored with @opennextjs/aws. Their absence would mean the
        // vendored copies no longer resolve.
        const compute = fs
          .readdirSync(computeDir)
          .filter((f) => /\.(c|m)?js$/.test(f))
          .map((f) => fs.readFileSync(path.join(computeDir, f), "utf8"))
          .join("\n");
        for (const client of ["S3Client", "DynamoDBClient", "SQSClient"]) {
          expect(compute.includes(client), client).toBe(true);
        }
      }
    },
  );
});

/**
 * The adapter vendors OpenNext and no longer installs it into the app. An app
 * whose open-next.config.ts imports from @opennextjs/aws must declare it, as
 * the README says; with that declaration, type and value imports both build.
 */
describe("an OpenNext app whose open-next.config.ts imports @opennextjs/aws", () => {
  let tempDir: string;
  let appDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "adapter-nextjs-oncfg-"));
    const tarballs = path.join(tempDir, "tarballs");
    await fs.ensureDir(tarballs);
    const tarball = pack(packageDir, tarballs);
    // The version the bundle vendors, so the app's copy matches it.
    const openNextVersion = fs.readJsonSync(
      path.join(
        packageDir,
        "dist",
        "bundle",
        "node_modules",
        "@opennextjs",
        "aws",
        "package.json",
      ),
    ).version;
    appDir = path.join(tempDir, "app-router");
    await scaffoldFixture(tempDir, {
      nextVersion: "15.5.15",
      bundler: "turbopack",
      nextConfigOverride: `/** @type {import('next').NextConfig} */
module.exports = { outputFileTracingRoot: __dirname };
`,
      beforeBuild: (dir) => {
        execFileSync(
          "npm",
          [
            "install",
            "--no-audit",
            "--no-fund",
            "--save-dev",
            tarball,
            `@opennextjs/aws@${openNextVersion}`,
          ],
          { cwd: dir, stdio: "pipe" },
        );
        fs.writeFileSync(
          path.join(dir, "open-next.config.ts"),
          [
            'import type { OpenNextConfig } from "@opennextjs/aws/types/open-next.js";',
            'import dummyCache from "@opennextjs/aws/overrides/incrementalCache/dummy.js";',
            "const config = {",
            '  default: { override: { wrapper: "node", converter: "node", incrementalCache: async () => dummyCache } },',
            "} satisfies OpenNextConfig;",
            "export default config;",
            "",
          ].join("\n"),
        );
      },
    });
    await fs.remove(path.join(appDir, ".amplify"));
    execFileSync("npx", ["adapter-nextjs", "build"], {
      cwd: appDir,
      stdio: "pipe",
    });
  }, 600_000);

  afterAll(async () => {
    if (tempDir) await fs.remove(tempDir);
  });

  it("builds with the adapter and @opennextjs/aws declared by the app", () => {
    expect(
      fs.existsSync(path.join(appDir, ".amplify", "deployment-manifest.json")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(appDir, ".amplify", "compute", "default", "index.js"),
      ),
    ).toBe(true);
  });
});

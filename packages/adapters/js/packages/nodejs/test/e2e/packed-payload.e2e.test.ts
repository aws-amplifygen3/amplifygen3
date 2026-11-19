import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fixtureProject } from "../support/artifact-fixtures.js";

/**
 * Declared dependencies the tarball does not vendor. Copied from this
 * workspace's install, which holds the version `package.json` pins. The
 * platform package follows the host, as npm's optional-dependency install
 * does, so the test is valid on every build platform.
 */
const CONSUMER_PROVIDED_PACKAGES = [
  "esbuild",
  `@esbuild/${process.platform}-${process.arch}`,
];

/**
 * The packed payload — what a customer actually installs — must build a project
 * from outside this workspace.
 *
 * This is strictly stronger than driving `dist/bundle/cli.mjs` in place: `npm
 * pack` applies the `files` allowlist and npm's own always-ignore rules, so the
 * tarball can omit something the working tree happens to have.
 *
 * The tarball is EXTRACTED rather than `npm install`-ed on purpose. This package
 * depends on sibling workspace packages that are not resolvable from a registry
 * in a throwaway directory, so an install would fail for a reason that says
 * nothing about the artifact. `dist/bundle/` vendors its own `node_modules`
 * for everything except the declared dependencies with platform-specific
 * binaries (esbuild), which a consumer's install provides. The test stands in
 * for that install by placing exactly those packages in a `node_modules` beside
 * the extracted package — the layout `npm install` produces — so the shipped
 * payload is proven sufficient together with its declared dependencies, without
 * also testing npm's resolver.
 */

const require = createRequire(import.meta.url);

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/**
 * One source of truth for the bin target: the asserted tarball entry, the packed
 * `package.json` value, and the executed path are all derived from it. Pointing
 * it at a path the build does not emit therefore turns this whole file red,
 * which is how these assertions were shown to be non-vacuous.
 */
const BIN_RELATIVE_PATH = "dist/bundle/cli.mjs";
const EXPECTED_BIN = { "adapter-nodejs": `./${BIN_RELATIVE_PATH}` };
const TARBALL_ROOT = "package";
const EXPECTED_TARBALL_ENTRY = `${TARBALL_ROOT}/${BIN_RELATIVE_PATH}`;

const CONFIG_FILENAME = "amplify.jsonc";
const MANIFEST_FILENAME = "deployment-manifest.json";
const FIXTURE_NAME = "standalone-server";

const HOOK_TIMEOUT_MS = 300_000;
const PACK_TIMEOUT_MS = 300_000;
const TAR_TIMEOUT_MS = 120_000;
const CLI_TIMEOUT_MS = 120_000;

interface PackedTarball {
  readonly tarballPath: string;
  /** Entry list read from the tarball itself, not from npm's JSON report. */
  readonly entries: readonly string[];
  /** Entry list npm reports, rooted without the `package/` prefix. */
  readonly reportedFiles: readonly string[];
}

interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const temporaryDirectories: string[] = [];

function createTemporaryDirectory(label: string): string {
  const created = mkdtempSync(path.join(tmpdir(), `amplify-packed-${label}-`));
  temporaryDirectories.push(created);
  return created;
}

/**
 * `--ignore-scripts` guarantees packing OBSERVES the artifact instead of
 * regenerating it: this package's `build` deletes `dist/bundle` before
 * re-emitting it, so a lifecycle script reaching that command mid-run would pack
 * a half-written tree.
 *
 * `--pack-destination` keeps the tarball out of the package directory, so even a
 * failed run cannot leave a stray `.tgz` inside the repository.
 */
function packTarball(destination: string): PackedTarball {
  const packed = spawnSync(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", destination],
    { cwd: packageRoot, encoding: "utf8", timeout: PACK_TIMEOUT_MS },
  );

  expect(packed.error).toBeUndefined();
  expect(packed.status, `npm pack stderr: ${packed.stderr}`).toBe(0);

  const reports: unknown = JSON.parse(packed.stdout);
  const report = (Array.isArray(reports) ? reports[0] : reports) as {
    readonly filename: string;
    readonly files: readonly { readonly path: string }[];
  };

  const tarballPath = path.join(destination, report.filename);
  const listed = spawnSync("tar", ["-tzf", tarballPath], {
    encoding: "utf8",
    timeout: TAR_TIMEOUT_MS,
  });
  expect(listed.status, `tar -tzf stderr: ${listed.stderr}`).toBe(0);

  return {
    tarballPath,
    entries: listed.stdout.split("\n").filter((line) => line.length > 0),
    reportedFiles: report.files.map((file) => file.path),
  };
}

function extractTarball(tarballPath: string, destination: string): string {
  const extracted = spawnSync("tar", ["-xzf", tarballPath, "-C", destination], {
    encoding: "utf8",
    timeout: TAR_TIMEOUT_MS,
  });
  expect(extracted.status, `tar -xzf stderr: ${extracted.stderr}`).toBe(0);
  const extractedPackage = path.join(destination, TARBALL_ROOT);
  provideConsumerDependencies(destination);
  return extractedPackage;
}

/**
 * Stands in for the consumer's `npm install`: the packages it would place
 * beside the installed adapter, and nothing else. A platform other than this
 * one would receive its own `@esbuild/<platform>`; the resolution path under
 * test is the same.
 */
function provideConsumerDependencies(destination: string): void {
  const consumerNodeModules = path.join(destination, "node_modules");
  for (const name of CONSUMER_PROVIDED_PACKAGES) {
    const source = require.resolve(`${name}/package.json`, {
      paths: [packageRoot],
    });
    // Copied, not linked: a symlink resolves to its workspace realpath and
    // esbuild would locate its platform package through the workspace.
    cpSync(path.dirname(source), path.join(consumerNodeModules, name), {
      recursive: true,
      dereference: true,
    });
  }
}

/**
 * The fixture is COPIED, never built in place: `standalone-server.e2e.test.ts`
 * asserts the checked-in fixture never gains a `.amplify` directory.
 */
function copyFixtureProject(label: string): string {
  const projectRoot = createTemporaryDirectory(label);
  cpSync(fixtureProject(FIXTURE_NAME), projectRoot, { recursive: true });
  return realpathSync(projectRoot);
}

function declareServer(projectRoot: string): void {
  writeFileSync(
    path.join(projectRoot, CONFIG_FILENAME),
    `{
  // Declares the server the packed CLI is expected to package.
  "servers": {
    "default": { "entrypoint": "server.js" }
  }
}
`,
    "utf8",
  );
}

function runPackedCli(cliPath: string, projectRoot: string): CliRun {
  const run = spawnSync(process.execPath, [cliPath, "build"], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: CLI_TIMEOUT_MS,
  });
  expect(run.error).toBeUndefined();
  return {
    status: run.status,
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
  };
}

describe("the packed tarball builds a project from outside the workspace", () => {
  let packed: PackedTarball;
  let extractedPackage: string;
  let packedCli: string;
  let extractRoot: string;
  let projectRoot: string;
  let build: CliRun;

  beforeAll(() => {
    packed = packTarball(createTemporaryDirectory("tgz"));

    extractRoot = createTemporaryDirectory("extract");
    extractedPackage = extractTarball(packed.tarballPath, extractRoot);
    packedCli = path.join(extractedPackage, BIN_RELATIVE_PATH);

    projectRoot = copyFixtureProject("project");
    declareServer(projectRoot);

    build = runPackedCli(packedCli, projectRoot);
  }, HOOK_TIMEOUT_MS);

  afterAll(() => {
    for (const directory of temporaryDirectories) {
      rmSync(directory, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT_MS);

  it("ships the bin target in the tarball itself", () => {
    expect(packed.entries).toContain(EXPECTED_TARBALL_ENTRY);
    expect(packed.reportedFiles).toContain(BIN_RELATIVE_PATH);
  });

  it("still declares the bin target in the packed package.json", () => {
    const manifest: unknown = JSON.parse(
      readFileSync(path.join(extractedPackage, "package.json"), "utf8"),
    );
    expect((manifest as { readonly bin?: unknown }).bin).toEqual(EXPECTED_BIN);
  });

  it("executes a payload extracted outside this workspace", () => {
    expect(statSync(packedCli).isFile()).toBe(true);
    expect(packedCli.startsWith(realpathSync(extractRoot))).toBe(true);
    expect(
      realpathSync(extractRoot).startsWith(realpathSync(packageRoot)),
    ).toBe(false);
  });

  it("builds the copied fixture to exit 0", () => {
    expect(build.status, `packed CLI stderr: ${build.stderr}`).toBe(0);
    expect(build.stderr).toBe("");
  });

  it("produces a schema-valid deployment manifest", () => {
    const raw = readFileSync(
      path.join(projectRoot, ".amplify", MANIFEST_FILENAME),
      "utf8",
    );
    const manifest = validateHostingManifest(JSON.parse(raw));
    expect(Object.keys(manifest.compute)).toEqual(["default"]);
  });

  /**
   * The copied fixture carries a conventional `server.js`, so a non-zero exit
   * here proves the packed binary requires the declaration rather than quietly
   * falling back to the convention.
   */
  it("requires a declared entrypoint rather than assuming server.js", () => {
    const undeclared = copyFixtureProject("undeclared");
    const run = runPackedCli(packedCli, undeclared);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(path.join(undeclared, CONFIG_FILENAME));
    expect(run.stderr).toContain("entrypoint");
  });
});

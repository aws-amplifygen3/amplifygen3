import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readManifest } from "../support/artifact-fixtures.js";
import {
  CLI_BUNDLE,
  envWithoutRecursionSentinels,
  firstStderrLine,
  requireBundledCli,
  snapshotTree,
  spawnBundledCli,
  stagingLeftovers,
  type CliRun,
} from "../support/cli-e2e.js";
import {
  createFixtureProjects,
  writeBuildScript,
  writeStandaloneConfig,
  writeTranspiledDistFixture,
} from "../support/cli-project-fixtures.js";
import { startEmulatorSession } from "../support/emulator-session.js";
import { get } from "../support/lifecycle-wire.js";

const CASE_TIMEOUT_MS = 120_000;

/**
 * `runProjectBuild` imposes no timeout of its own, so every invocation is bounded
 * here instead. No fixture build script below sleeps or waits, so this ceiling
 * only ever fires on a genuine hang.
 */
const CLI_TIMEOUT_MS = 90_000;

const PACKAGED_MARKER = "Packaged standalone-server";

const projects = createFixtureProjects("standalone-server");

afterAll(() => {
  projects.cleanup();
}, CASE_TIMEOUT_MS);

beforeAll(() => {
  requireBundledCli(
    "Run `npm run build` in packages/nodejs before this suite.",
  );
});

function runCli(projectRoot: string): CliRun {
  return spawnBundledCli({
    args: ["build"],
    cwd: projectRoot,
    timeoutMs: CLI_TIMEOUT_MS,
    env: envWithoutRecursionSentinels(),
  });
}

/**
 * Asserts a build failed without publishing anything.
 *
 * `signal` is checked because a bounded spawn that was killed on timeout also
 * reports a non-zero status: without this, a hang would read as the rejection
 * under test. The stdout check is the other half - `packageServer` prints its
 * success line on stdout, so its absence proves no artifact was published.
 */
function expectRejected(run: CliRun): void {
  expect(run.signal).toBeNull();
  expect(run.status).not.toBe(0);
  expect(run.stdout).not.toContain(PACKAGED_MARKER);
}

/**
 * Drives the BUNDLED CLI as a real subprocess against copied fixtures and serves
 * the resulting artifacts over the hosting emulator.
 *
 * Every negative case here is an expected customer condition, so stderr is the
 * actionable message alone: no usage block, and no stack frames unless
 * `--verbose` is passed. Assertions target the first stderr line.
 */
describe("bundled CLI against a copied standalone-server project", () => {
  it(
    "packages a compute-only artifact and serves it end to end",
    async () => {
      const workspace = projects.copy("cli-happy");
      writeStandaloneConfig(workspace.root, { entrypoint: "server.js" });

      const run = runCli(workspace.root);

      expect(run.status).toBe(0);
      expect(run.stdout).toContain(PACKAGED_MARKER);

      const manifest = readManifest(workspace.outputDir);
      expect(manifest.staticAssets).toBe("");
      expect(existsSync(path.join(workspace.outputDir, "static"))).toBe(false);
      expect(manifest.routes).toHaveLength(1);
      expect(manifest.routes[0]?.source).toBe("^/.*$");
      expect(manifest.routes[0]?.target).toEqual({
        kind: "compute",
        computeName: "default",
      });

      const session = await startEmulatorSession({
        outputDir: workspace.outputDir,
        readyPath: "/health",
      });
      try {
        const health = await get(session.port, "/health");
        expect(health.status).toBe(200);
        expect(JSON.parse(health.body)).toMatchObject({ status: "ok" });

        const unmatched = await get(session.port, "/no/such/page");
        expect(unmatched.status).toBe(200);
        expect(JSON.parse(unmatched.body)).toMatchObject({
          handledBy: "standalone-server",
          path: "/no/such/page",
        });

        const queried = await get(session.port, "/echo?probe=1");
        expect(queried.status).toBe(200);
        expect(JSON.parse(queried.body)).toMatchObject({
          path: "/echo?probe=1",
        });
      } finally {
        await session.stop();
      }
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "runs the customer's own build script before packaging",
    () => {
      const workspace = projects.copy("cli-build-script");
      writeStandaloneConfig(workspace.root, { entrypoint: "server.js" });
      writeBuildScript(
        workspace.root,
        `node -e "require('node:fs').writeFileSync('build-ran.txt','1')"`,
      );

      const run = runCli(workspace.root);

      expect(run.status).toBe(0);
      expect(existsSync(path.join(workspace.root, "build-ran.txt"))).toBe(true);
      expect(run.stdout).toContain(PACKAGED_MARKER);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "packages once when the build script invokes the adapter again",
    () => {
      const workspace = projects.copy("cli-recursion");
      writeStandaloneConfig(workspace.root, { entrypoint: "server.js" });
      writeBuildScript(
        workspace.root,
        `node ${JSON.stringify(CLI_BUNDLE)} build`,
      );

      const run = runCli(workspace.root);

      expect(run.signal).toBeNull();
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("exits without packaging");
      expect(run.stdout.split(PACKAGED_MARKER)).toHaveLength(2);
      expect(readManifest(workspace.outputDir).routes).toHaveLength(1);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "refuses to build with no config file even when a conventional server.js exists",
    () => {
      const workspace = projects.copy("cli-no-config");
      const conventionalEntry = path.join(workspace.root, "server.js");
      expect(existsSync(conventionalEntry)).toBe(true);
      expect(existsSync(path.join(workspace.root, "amplify.jsonc"))).toBe(
        false,
      );

      const run = runCli(workspace.root);

      expectRejected(run);
      const message = firstStderrLine(run);
      expect(message).toContain(path.join(workspace.root, "amplify.jsonc"));
      expect(run.stderr).toContain("entrypoint");
      expect(existsSync(workspace.outputDir)).toBe(false);
      expect(existsSync(conventionalEntry)).toBe(true);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "packages an entrypoint that only exists after the customer build",
    async () => {
      const workspace = projects.copy("cli-transpiled");
      writeStandaloneConfig(workspace.root, { entrypoint: "dist/server.js" });
      writeTranspiledDistFixture(workspace.root);
      writeBuildScript(workspace.root, "node scripts/emit-dist.mjs");
      expect(existsSync(path.join(workspace.root, "dist"))).toBe(false);

      const run = runCli(workspace.root);

      expect(run.status).toBe(0);
      expect(existsSync(path.join(workspace.root, "dist", "server.js"))).toBe(
        true,
      );

      const session = await startEmulatorSession({
        outputDir: workspace.outputDir,
        readyPath: "/health",
      });
      try {
        const health = await get(session.port, "/health");
        expect(health.status).toBe(200);
        // `handledBy` discriminates WHICH file was packaged: the fixture's own
        // server.js also answers /health, so a plain 200 would not prove the
        // build-produced entrypoint is the one running.
        expect(JSON.parse(health.body)).toMatchObject({
          status: "ok",
          handledBy: "transpiled-dist",
        });
      } finally {
        await session.stop();
      }
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "rejects an output directory equal to the project root without deleting it",
    () => {
      const workspace = projects.copy("cli-destructive");
      writeStandaloneConfig(workspace.root, { entrypoint: "server.js" }, ".");

      const run = runCli(workspace.root);

      expectRejected(run);
      expect(firstStderrLine(run)).toContain("would remove the entire project");
      expect(existsSync(path.join(workspace.root, "server.js"))).toBe(true);
      expect(existsSync(path.join(workspace.root, "package.json"))).toBe(true);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "leaves the previous artifact intact when a declared entrypoint names a nonexistent file",
    () => {
      const workspace = projects.copy("cli-missing-entry");
      writeStandaloneConfig(workspace.root, { entrypoint: "server.js" });
      expect(runCli(workspace.root).status).toBe(0);
      const published = snapshotTree(workspace.outputDir);
      expect(published).not.toBe("");

      writeStandaloneConfig(workspace.root, {
        entrypoint: "dist/nonexistent.js",
      });
      const run = runCli(workspace.root);

      expectRejected(run);
      expect(firstStderrLine(run)).toContain("is not a file");
      expect(existsSync(workspace.outputDir)).toBe(true);
      expect(snapshotTree(workspace.outputDir)).toBe(published);
      expect(stagingLeftovers(workspace.root)).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "leaves the previous artifact intact when a declared entrypoint names a directory",
    () => {
      const workspace = projects.copy("cli-directory-entry");
      writeStandaloneConfig(workspace.root, { entrypoint: "server.js" });
      expect(runCli(workspace.root).status).toBe(0);
      const before = snapshotTree(workspace.outputDir);
      expect(before).not.toBe("");

      mkdirSync(path.join(workspace.root, "dist"), { recursive: true });
      writeStandaloneConfig(workspace.root, { entrypoint: "dist" });
      const run = runCli(workspace.root);

      expectRejected(run);
      expect(firstStderrLine(run)).toContain("is not a file");
      // `existsSync` semantics would accept a directory here, let packaging
      // delete the output directory, and only then fail - so byte identity is
      // what separates `isFile` from `existsSync`.
      expect(snapshotTree(workspace.outputDir)).toBe(before);
    },
    CASE_TIMEOUT_MS,
  );
});

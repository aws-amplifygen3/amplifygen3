import {
  cpSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fixtureProject, readManifest } from "../support/artifact-fixtures.js";
import {
  artifactPath as artifact,
  firstStderrLine,
  spawnBundledCliChecked,
  type CompletedCliRun as CliResult,
} from "../support/cli-e2e.js";
import {
  createSuiteWorkspace,
  writeInlineAmplifyConfig as writeConfig,
} from "../support/cli-project-fixtures.js";
import {
  startEmulatorSession,
  type EmulatorSession,
} from "../support/emulator-session.js";
import { get } from "../support/lifecycle-wire.js";

const SETUP_TIMEOUT_MS = 120_000;

/**
 * Deliberately below the 60s `testTimeout` in `vitest.config.ts`, so this bound
 * fires first and reports which invocation hung. `runProjectBuild` spawns the
 * customer's build script with no timeout of its own, so an unbounded spawn here
 * would hang the whole run instead of failing it.
 */
const CLI_TIMEOUT_MS = 45_000;

const FIXTURE_NAME = "static-with-api";
const STATIC_CATCH_ALL = "^/.*$";
const SERVER_FIELDS =
  '"entrypoint": "api/server.js", "routes": ["/api"], "static_directory": "public"';

const suite = createSuiteWorkspace("amplify-nodejs-cli-static-", FIXTURE_NAME);

/**
 * Runs the bundled CLI against a project root passed as the positional argument,
 * from a working directory that is NOT the project: an implementation that
 * ignored the positional root and fell back to `process.cwd()` would package the
 * wrong directory and fail loudly rather than pass by coincidence.
 */
function runBundledCli(projectRoot: string): CliResult {
  return spawnBundledCliChecked({
    args: ["build", projectRoot],
    cwd: suite.root,
    timeoutMs: CLI_TIMEOUT_MS,
    buildHint: "Run `npm run build -w packages/nodejs` before this suite.",
  });
}

afterAll(() => {
  suite.remove();
});

describe("bundled CLI packages static-plus-API and serves it", () => {
  let projectRoot: string;
  let session: EmulatorSession | undefined;
  let result: CliResult;
  let manifest: HostingManifest;

  /** The session `beforeAll` started, narrowed for the request cases below. */
  function activeSession(): EmulatorSession {
    if (session === undefined) throw new Error("emulator session not started");
    return session;
  }

  beforeAll(async () => {
    projectRoot = suite.copyProject("happy");
    writeConfig(projectRoot, SERVER_FIELDS);

    result = runBundledCli(projectRoot);
    expect(result.status, `stderr:\n${result.stderr}`).toBe(0);

    manifest = readManifest(artifact(projectRoot));
    session = await startEmulatorSession({
      outputDir: artifact(projectRoot),
      readyPath: "/api/ready",
    });
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await session?.stop();
  }, SETUP_TIMEOUT_MS);

  it("reports the static-with-api classification on stdout", () => {
    expect(result.stdout).toContain("Packaged static-with-api (compute: api)");
    expect(result.stderr).toBe("");
  });

  it("copies the static directory into the artifact's static directory", () => {
    expect(manifest.staticAssets).toBe("static");
    expect(
      readFileSync(artifact(projectRoot, "static", "index.html"), "utf8"),
    ).toContain("STATIC_INDEX_MARKER");
  });

  it("places the API compute route ahead of the static catch-all", () => {
    const computeIndex = manifest.routes.findIndex(
      (route) => route.target?.kind === "compute",
    );
    const staticIndex = manifest.routes.findIndex(
      (route) => route.target?.kind === "static",
    );

    expect(computeIndex).toBe(0);
    expect(staticIndex).toBeGreaterThan(computeIndex);
    expect(manifest.routes[staticIndex]?.source).toBe(STATIC_CATCH_ALL);
  });

  it("leaves no artifact directory inside the checked-in fixture", () => {
    expect(
      existsSync(path.join(fixtureProject(FIXTURE_NAME), ".amplify")),
    ).toBe(false);
  });

  it("serves / from static assets", async () => {
    const response = await get(activeSession().port, "/");

    expect(response.status).toBe(200);
    expect(response.body).toContain("STATIC_INDEX_MARKER");
    expect(response.headers["content-type"]).toContain("text/html");
  });

  it("serves /about.html from static assets", async () => {
    const response = await get(activeSession().port, "/about.html");

    expect(response.status).toBe(200);
    expect(response.body).toContain("STATIC_ABOUT_MARKER");
  });

  it("reaches compute for /api/echo with the prefix preserved", async () => {
    const response = await get(activeSession().port, "/api/echo");

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      handledBy: "static-with-api-server",
      path: "/api/echo",
    });
  });

  it("preserves the full nested path and query string", async () => {
    const response = await get(
      activeSession().port,
      "/api/nested/deep?probe=1",
    );

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      path: "/api/nested/deep?probe=1",
    });
  });
});

/**
 * `public/` does not exist when the CLI starts; only the customer's `build`
 * script creates it. This is the one case that pins build-then-package ordering
 * end to end: were packaging to run first, `resolveStaticAssets`
 * (`src/static-assets.ts:64-71`) would throw "was not found" and the exit code
 * would be 1. The static-directory-never-existed case below is the control that
 * proves this test can fail that way.
 */
describe("bundled CLI runs the customer build before packaging", () => {
  let projectRoot: string;
  let result: CliResult;

  beforeAll(() => {
    projectRoot = suite.copyProject("build-first");
    rmSync(path.join(projectRoot, "public"), { recursive: true, force: true });
    writeFileSync(
      path.join(projectRoot, "package.json"),
      `{
  "name": "amplify-e2e-static-with-api",
  "private": true,
  "version": "0.0.0",
  "type": "module",
  "scripts": {
    "build": "mkdir -p public && printf '<h1>REBUILT_INDEX_MARKER</h1>' > public/index.html"
  }
}
`,
      "utf8",
    );
    writeConfig(projectRoot, SERVER_FIELDS);

    expect(existsSync(path.join(projectRoot, "public"))).toBe(false);
    result = runBundledCli(projectRoot);
  }, SETUP_TIMEOUT_MS);

  it("exits 0 and still names the static directory in the manifest", () => {
    expect(result.status, `stderr:\n${result.stderr}`).toBe(0);
    expect(readManifest(artifact(projectRoot)).staticAssets).toBe("static");
  });

  it("packages the file the build script produced", () => {
    expect(
      readFileSync(artifact(projectRoot, "static", "index.html"), "utf8"),
    ).toContain("REBUILT_INDEX_MARKER");
  });

  it("replaces the previous artifact instead of merging into it", () => {
    const stale = artifact(projectRoot, "ZZ_STALE_SENTINEL.txt");
    writeFileSync(stale, "stale\n", "utf8");

    const second = runBundledCli(projectRoot);

    expect(second.status, `stderr:\n${second.stderr}`).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(readManifest(artifact(projectRoot)).staticAssets).toBe("static");
  });
});

describe("bundled CLI rejects a static-plus-API misconfiguration", () => {
  it("rejects a static directory that never existed, naming the build remedy", () => {
    const projectRoot = suite.copyProject("static-missing");
    rmSync(path.join(projectRoot, "public"), { recursive: true, force: true });
    writeConfig(projectRoot, SERVER_FIELDS);

    const result = runBundledCli(projectRoot);
    const message = firstStderrLine(result);

    expect(result.status).not.toBe(0);
    expect(message).toContain("was not found");
    // `resolveStaticAssets` reports the raw resolved path; the guards below
    // canonicalize through realpath. Do not normalize these to match.
    expect(message).toContain(path.join(projectRoot, "public"));
    expect(message).toContain("Build the project");
  });

  /**
   * `normalizeServers` defaults an omitted `routes` to `["/"]`, which matches
   * every path ahead of the static catch-all and would leave the static site
   * silently unreachable. Naming both the offending prefix and the key to set is
   * the entire value of rejecting this instead of shipping a dead static tree.
   */
  it("rejects an omitted routes list, naming the / prefix and the routes key", () => {
    const projectRoot = suite.copyProject("routes-omitted");
    writeConfig(
      projectRoot,
      '"entrypoint": "api/server.js", "static_directory": "public"',
    );

    const result = runBundledCli(projectRoot);
    const message = firstStderrLine(result);

    expect(result.status).not.toBe(0);
    expect(message).toContain('"/"');
    expect(message).toContain("routes");
    expect(existsSync(artifact(projectRoot))).toBe(false);
  });

  it("rejects a static directory nested in the output directory, naming both resolved paths", () => {
    const projectRoot = suite.copyProject("static-in-output");
    const staticSource = artifact(projectRoot, "public");
    cpSync(path.join(projectRoot, "public"), staticSource, { recursive: true });
    writeConfig(
      projectRoot,
      '"entrypoint": "api/server.js", "routes": ["/api"], "static_directory": ".amplify/public"',
    );

    const result = runBundledCli(projectRoot);
    const message = firstStderrLine(result);
    const realOutput = path.join(realpathSync(projectRoot), ".amplify");

    expect(result.status).not.toBe(0);
    // Each path is pinned inside its own clause. Asserting the two paths alone
    // would be redundant, because the output path is a prefix of the static one.
    expect(message).toContain(`resolves to ${realOutput},`);
    expect(message).toContain(`at ${path.join(realOutput, "public")}.`);
    expect(existsSync(path.join(staticSource, "index.html"))).toBe(true);
  });

  it("rejects a static directory outside the project, naming the project root", () => {
    const projectRoot = suite.copyProject("static-escape");
    writeConfig(
      projectRoot,
      '"entrypoint": "api/server.js", "routes": ["/api"], "static_directory": "../escape"',
    );

    const result = runBundledCli(projectRoot);
    const message = firstStderrLine(result);

    expect(result.status).not.toBe(0);
    expect(message).toContain("outside the project root");
    expect(message).toContain(projectRoot);
  });
});

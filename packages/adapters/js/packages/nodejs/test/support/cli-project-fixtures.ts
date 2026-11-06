import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createArtifactWorkspace,
  fixtureProject,
  removeArtifactWorkspace,
  type ArtifactWorkspace,
} from "./artifact-fixtures.js";

export interface FixtureProjects {
  copy(label: string): ArtifactWorkspace;
  cleanup(): void;
}

/**
 * Private copies of a checked-in fixture, each used as a project root.
 *
 * The copy is mandatory rather than tidy: the CLI derives its output directory
 * from the project root, so building in place would write `.amplify` into
 * version-controlled files - which `standalone-server.e2e.test.ts:61-65`
 * explicitly asserts never happens. The workspace root doubles as the project
 * root so the declared `.amplify` lands exactly on `workspace.outputDir`.
 */
export function createFixtureProjects(fixtureName: string): FixtureProjects {
  const workspaces: ArtifactWorkspace[] = [];

  return {
    copy(label) {
      const workspace = createArtifactWorkspace(label);
      workspaces.push(workspace);
      cpSync(fixtureProject(fixtureName), workspace.root, { recursive: true });
      return workspace;
    },
    cleanup() {
      for (const workspace of workspaces) removeArtifactWorkspace(workspace);
      workspaces.length = 0;
    },
  };
}

export interface SuiteWorkspace {
  readonly root: string;
  copyProject(label: string): string;
  remove(): void;
}

/**
 * One suite-scoped parent under the OS temp root, with a `mkdtemp` child per
 * project. Two checkouts running the suite concurrently therefore cannot share a
 * project path, and cleanup is a single removal.
 */
export function createSuiteWorkspace(
  prefix: string,
  fixtureName: string,
): SuiteWorkspace {
  const root = mkdtempSync(path.join(tmpdir(), prefix));

  return {
    root,
    copyProject(label) {
      const projectRoot = path.join(
        mkdtempSync(path.join(root, `${label}-`)),
        "project",
      );
      cpSync(fixtureProject(fixtureName), projectRoot, { recursive: true });
      return projectRoot;
    },
    remove() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function writeAmplifyConfigFile(
  projectRoot: string,
  config: unknown,
): void {
  writeFileSync(
    path.join(projectRoot, "amplify.jsonc"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  );
}

/**
 * Declares exactly one server named `default`, the shape the standalone-server
 * suite builds every case from.
 */
export function writeStandaloneConfig(
  projectRoot: string,
  server: { readonly entrypoint: string },
  outputDirectory = ".amplify",
): void {
  writeAmplifyConfigFile(projectRoot, {
    name: "amplify-e2e-cli-standalone",
    deploy: { output_directory: outputDirectory },
    servers: { default: server },
  });
}

export function writeInlineAmplifyConfig(
  projectRoot: string,
  serverFields: string,
): void {
  writeFileSync(
    path.join(projectRoot, "amplify.jsonc"),
    `{
  "name": "qa",
  "deploy": { "output_directory": ".amplify" },
  "servers": {
    "api": { ${serverFields} }
  }
}
`,
    "utf8",
  );
}

export function writeBuildScript(projectRoot: string, script: string): void {
  const manifestPath = path.join(projectRoot, "package.json");
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ ...(parsed as object), scripts: { build: script } }, null, 2)}\n`,
    "utf8",
  );
}

/**
 * Writes a server source file plus the build script that copies it to
 * `dist/server.js`, for the case where the entrypoint only exists after the
 * customer build.
 *
 * Two plain writes, not one source-generating script: that would need three
 * levels of quote nesting, where one slip fails for the wrong reason.
 */
export function writeTranspiledDistFixture(projectRoot: string): void {
  mkdirSync(path.join(projectRoot, "scripts"), { recursive: true });
  writeFileSync(
    path.join(projectRoot, "server.transpiled.js"),
    [
      'import http from "node:http";',
      "",
      "const body = JSON.stringify({",
      '  status: "ok",',
      '  handledBy: "transpiled-dist",',
      "});",
      "",
      "http",
      "  .createServer((req, res) => {",
      "    res.writeHead(200, {",
      '      "content-type": "application/json",',
      '      "content-length": Buffer.byteLength(body),',
      "    });",
      "    res.end(body);",
      "  })",
      "  .listen(process.env.PORT, process.env.HOST);",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(projectRoot, "scripts", "emit-dist.mjs"),
    [
      'import { copyFileSync, mkdirSync } from "node:fs";',
      "",
      'mkdirSync("dist", { recursive: true });',
      'copyFileSync("server.transpiled.js", "dist/server.js");',
      "",
    ].join("\n"),
    "utf8",
  );
}

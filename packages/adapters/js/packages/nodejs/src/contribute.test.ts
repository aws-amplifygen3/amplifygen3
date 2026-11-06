import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CALLER_MANIFEST_MARKER,
  CONTRIBUTE_TIMEOUT_MS,
  digestOutsideCompute,
  seedCallerOutput,
  STATIC_MARKER,
  writeDeclaredServerProject,
  writeProjectFile,
  writeStandaloneProject,
} from "../test/support/contribution-fixtures.js";
import { contributeServer } from "./contribute.js";

const STATIC_FRAMEWORK = { name: "Astro", hasServerCompute: false } as const;
const API_SERVER = { api: { entrypoint: "api/server.js", routes: ["/api"] } };

let projectRoot: string;
let outputDir: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "amplify-contrib-"));
  outputDir = join(projectRoot, ".amplify");
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

async function contributeApi(): Promise<
  Awaited<ReturnType<typeof contributeServer>>
> {
  return contributeServer({
    projectRoot,
    outputDir,
    framework: STATIC_FRAMEWORK,
    servers: API_SERVER,
  });
}

describe("contributeServer / inference is not consulted for a declared server", () => {
  it(
    "packages a declared entrypoint despite an unrelated invalid package scope",
    async () => {
      writeProjectFile(projectRoot, "package.json", "{ not json\n");
      writeProjectFile(projectRoot, "server.js", "module.exports = 1;\n");
      writeProjectFile(
        projectRoot,
        "api/server.mjs",
        'import http from "node:http";\nhttp.createServer(() => {}).listen(0);\n',
      );
      seedCallerOutput(outputDir);

      const contribution = await contributeServer({
        projectRoot,
        outputDir,
        framework: STATIC_FRAMEWORK,
        servers: { api: { entrypoint: "api/server.mjs", routes: ["/api"] } },
      });

      expect(contribution.computeNames).toEqual(["api"]);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );
});

describe("contributeServer / re-emitting into a reused artifact directory", () => {
  it(
    "clears the previous contribution so a deleted project file cannot survive",
    async () => {
      writeDeclaredServerProject(projectRoot);
      // `doomed.js` must be reachable from the entry to be packaged at all now
      // that only the traced closure is copied; the server imports it so the
      // first emit includes it.
      writeProjectFile(
        projectRoot,
        "api/server.js",
        `import "./doomed.js";\nimport http from "node:http";\nhttp.createServer((req, res) => res.end("ok")).listen(process.env.PORT);\n`,
      );
      writeProjectFile(projectRoot, "api/doomed.js", "export const x = 1;\n");
      seedCallerOutput(outputDir);
      const appDir = join(outputDir, "compute", "api", "app");

      await contributeApi();
      expect(existsSync(join(appDir, "api", "doomed.js"))).toBe(true);

      // Drop both the import and the file; the re-emit must not carry the stale
      // copy forward from the previous contribution.
      writeProjectFile(
        projectRoot,
        "api/server.js",
        `import http from "node:http";\nhttp.createServer((req, res) => res.end("ok")).listen(process.env.PORT);\n`,
      );
      rmSync(join(projectRoot, "api", "doomed.js"));
      await contributeApi();

      expect(existsSync(join(appDir, "api", "doomed.js"))).toBe(false);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "leaves every caller-owned file outside compute byte-identical",
    async () => {
      writeDeclaredServerProject(projectRoot);
      seedCallerOutput(outputDir);

      await contributeApi();
      const before = digestOutsideCompute(outputDir);
      await contributeApi();

      expect(digestOutsideCompute(outputDir)).toEqual(before);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "leaves a sibling compute a previous run contributed",
    async () => {
      writeDeclaredServerProject(projectRoot);
      writeStandaloneProject(projectRoot);
      seedCallerOutput(outputDir);

      await contributeApi();
      await contributeServer({
        projectRoot,
        outputDir,
        framework: STATIC_FRAMEWORK,
        servers: { web: { entrypoint: "server.js", routes: ["/web"] } },
      });

      expect(existsSync(join(outputDir, "compute", "api", "index.js"))).toBe(
        true,
      );
      expect(existsSync(join(outputDir, "compute", "web", "index.js"))).toBe(
        true,
      );
    },
    CONTRIBUTE_TIMEOUT_MS,
  );
});

describe("contributeServer / contribution data", () => {
  it(
    "returns the compute entry, its routes, and its names",
    async () => {
      writeDeclaredServerProject(projectRoot);
      seedCallerOutput(outputDir);

      const contribution = await contributeApi();

      expect(contribution.computeNames).toEqual(["api"]);
      expect(contribution.compute).toEqual({
        api: {
          runtime: "NodeJs-24.x",
          directory: "compute/api",
          entrypoint: "index.js",
        },
      });
      expect(contribution.routes).toEqual([
        {
          source: "^/api(?:/.*)?$",
          target: { kind: "compute", computeName: "api" },
          fallback: { kind: "compute", computeName: "api" },
        },
      ]);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "returns no static catch-all, because the caller already owns one",
    async () => {
      writeDeclaredServerProject(projectRoot);
      seedCallerOutput(outputDir);

      const contribution = await contributeApi();

      expect(contribution.routes.map((route) => route.target?.kind)).toEqual([
        "compute",
      ]);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "anchors every declared prefix and never rewrites the request path",
    async () => {
      writeDeclaredServerProject(projectRoot);
      seedCallerOutput(outputDir);

      const contribution = await contributeServer({
        projectRoot,
        outputDir,
        framework: STATIC_FRAMEWORK,
        servers: {
          api: {
            entrypoint: "api/server.js",
            routes: ["/api", "/internal/v1"],
          },
        },
      });

      expect(contribution.routes.map((route) => route.source)).toEqual([
        "^/api(?:/.*)?$",
        "^/internal/v1(?:/.*)?$",
      ]);
      for (const route of contribution.routes) {
        expect(route.target).toEqual({ kind: "compute", computeName: "api" });
        expect(JSON.stringify(route)).not.toContain("targetUri");
      }
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "routes every path to the compute when the caller reports no framework",
    async () => {
      writeStandaloneProject(projectRoot);
      seedCallerOutput(outputDir);

      const contribution = await contributeServer({ projectRoot, outputDir });

      expect(contribution.computeNames).toEqual(["default"]);
      expect(contribution.routes.map((route) => route.source)).toEqual([
        "^/.*$",
      ]);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );
});

describe("contributeServer / caller-owned output directory", () => {
  it(
    "writes the compute artifact under the caller's output directory",
    async () => {
      writeDeclaredServerProject(projectRoot);
      seedCallerOutput(outputDir);

      await contributeApi();

      expect(existsSync(join(outputDir, "compute", "api", "index.js"))).toBe(
        true,
      );
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "leaves every pre-existing caller file byte-for-byte unchanged",
    async () => {
      writeDeclaredServerProject(projectRoot);
      seedCallerOutput(outputDir);
      const before = digestOutsideCompute(outputDir);

      await contributeApi();

      expect(digestOutsideCompute(outputDir)).toEqual(before);
      expect(
        readFileSync(join(outputDir, "deployment-manifest.json"), "utf8"),
      ).toContain(CALLER_MANIFEST_MARKER);
      expect(
        readFileSync(join(outputDir, "static", "index.html"), "utf8"),
      ).toContain(STATIC_MARKER);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "adds only the compute directory to the caller's output root",
    async () => {
      writeDeclaredServerProject(projectRoot);
      seedCallerOutput(outputDir);
      const before = readdirSync(outputDir).sort();

      await contributeApi();

      expect(readdirSync(outputDir).sort()).toEqual(
        [...before, "compute"].sort(),
      );
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it(
    "authors no manifest when the caller has not written one yet",
    async () => {
      writeDeclaredServerProject(projectRoot);
      const bare = join(projectRoot, "bare-output");
      mkdirSync(bare, { recursive: true });

      await contributeServer({
        projectRoot,
        outputDir: bare,
        framework: STATIC_FRAMEWORK,
        servers: API_SERVER,
      });

      expect(readdirSync(bare)).toEqual(["compute"]);
      expect(existsSync(join(bare, "deployment-manifest.json"))).toBe(false);
    },
    CONTRIBUTE_TIMEOUT_MS,
  );

  it("refuses to create the caller's output directory itself", async () => {
    writeDeclaredServerProject(projectRoot);

    await expect(contributeApi()).rejects.toThrow(/output directory/i);

    expect(existsSync(outputDir)).toBe(false);
  });

  it("rejects an output path that is not a directory", async () => {
    writeDeclaredServerProject(projectRoot);
    writeStandaloneProject(projectRoot);

    await expect(
      contributeServer({
        projectRoot,
        outputDir: join(projectRoot, "server.js"),
        framework: STATIC_FRAMEWORK,
        servers: API_SERVER,
      }),
    ).rejects.toThrow(/not a directory/i);
  });
});

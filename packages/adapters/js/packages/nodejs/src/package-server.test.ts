import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { packageServer } from "./index.js";
import { emitCompute } from "./compute-emitter.js";

const PACKAGE_TIMEOUT_MS = 60_000;

const ESM_SERVER = `import http from "node:http";
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("ok");
});
server.listen(process.env.PORT, process.env.HOST);
`;

let projectRoot: string;
let outputDir: string;
let outsideDir: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "amplify-pkg-"));
  outputDir = join(projectRoot, ".amplify");
  outsideDir = mkdtempSync(join(tmpdir(), "amplify-pkg-outside-"));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

function writeFile(relative: string, contents: string): void {
  const absolute = join(projectRoot, relative);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents, "utf8");
}

function writeStandaloneProject(): void {
  writeFile("package.json", JSON.stringify({ name: "qa", main: "server.js" }));
  writeFile("server.js", ESM_SERVER);
}

function readManifest(): unknown {
  return JSON.parse(
    readFileSync(join(outputDir, "deployment-manifest.json"), "utf8"),
  );
}

/** Every sibling of the artifact root, so a leaked staging directory is visible. */
function siblingNames(): string[] {
  return readdirSync(dirname(outputDir)).sort();
}

describe("packageServer / standalone-server", () => {
  it(
    "writes a compute-only manifest whose staticAssets is the empty sentinel",
    async () => {
      writeStandaloneProject();

      const result = await packageServer({ projectRoot, outputDir });

      expect(result.classification).toBe("standalone-server");
      expect(result.computeNames).toEqual(["default"]);
      expect(result.outputDir).toBe(outputDir);

      const manifest = readManifest();
      expect(manifest).toMatchObject({
        version: 1,
        staticAssets: "",
        compute: {
          default: {
            runtime: "NodeJs-24.x",
            directory: "compute/default",
            entrypoint: "index.js",
          },
        },
      });
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    },
    PACKAGE_TIMEOUT_MS,
  );

  it.each([
    ["empty", ""],
    ["whitespace", "  "],
  ])(
    "treats an %s staticAssetsDir exactly like omitting it",
    async (_label, staticAssetsDir) => {
      writeStandaloneProject();

      const result = await packageServer({
        projectRoot,
        outputDir,
        staticAssetsDir,
      });

      expect(result.classification).toBe("standalone-server");
      expect(readManifest()).toMatchObject({ staticAssets: "" });
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "routes every path to the single compute and emits its launcher",
    async () => {
      writeStandaloneProject();

      await packageServer({ projectRoot, outputDir });

      const manifest = readManifest() as {
        routes: { source: string; target: { kind: string } }[];
      };
      expect(manifest.routes).toHaveLength(1);
      expect(manifest.routes[0].source).toBe("^/.*$");
      expect(manifest.routes[0].target.kind).toBe("compute");
      expect(
        existsSync(join(outputDir, "compute", "default", "index.js")),
      ).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "creates no static directory for a compute-only artifact",
    async () => {
      writeStandaloneProject();

      await packageServer({ projectRoot, outputDir });

      expect(readdirSync(outputDir).sort()).toEqual([
        "compute",
        "deployment-manifest.json",
      ]);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "matches the standalone manifest structure snapshot",
    async () => {
      writeStandaloneProject();

      await packageServer({ projectRoot, outputDir });

      expect(readManifest()).toMatchSnapshot();
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "replaces a dirty output root instead of merging with it",
    async () => {
      writeStandaloneProject();
      mkdirSync(join(outputDir, "compute", "stale"), { recursive: true });
      writeFileSync(join(outputDir, "compute", "stale", "index.js"), "stale");
      writeFileSync(
        join(outputDir, "deployment-manifest.json"),
        JSON.stringify({
          version: 1,
          routes: [],
          compute: {},
          staticAssets: "",
        }),
      );
      writeFileSync(join(outputDir, "orphan.txt"), "stale");

      await packageServer({ projectRoot, outputDir });

      expect(existsSync(join(outputDir, "orphan.txt"))).toBe(false);
      expect(existsSync(join(outputDir, "compute", "stale"))).toBe(false);
      const manifest = readManifest() as { compute: Record<string, unknown> };
      expect(Object.keys(manifest.compute)).toEqual(["default"]);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "never copies a previous artifact into the customer application copy",
    async () => {
      writeStandaloneProject();
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, "previous-artifact.txt"), "stale");

      await packageServer({ projectRoot, outputDir });

      const appDir = join(outputDir, "compute", "default", "app");
      expect(existsSync(join(appDir, ".amplify"))).toBe(false);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "skips a staging sibling abandoned by an earlier run without deleting it",
    async () => {
      writeStandaloneProject();
      const staleName = ".amplify.staging-interrupted";
      const stale = join(projectRoot, staleName);
      mkdirSync(join(stale, "compute", "default", "app"), { recursive: true });
      writeFileSync(
        join(stale, "compute", "default", "app", "payload.txt"),
        "prior payload",
      );

      await packageServer({ projectRoot, outputDir });

      const appDir = join(outputDir, "compute", "default", "app");
      expect(existsSync(join(appDir, staleName))).toBe(false);
      expect(existsSync(stale)).toBe(true);
      expect(siblingNames()).toEqual([
        ".amplify",
        staleName,
        "package.json",
        "server.js",
      ]);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "rebuilds a project containing a symlink to the published artifact",
    async () => {
      writeStandaloneProject();

      await packageServer({ projectRoot, outputDir });
      symlinkSync(outputDir, join(projectRoot, "artifact-link"));

      await packageServer({ projectRoot, outputDir });
      await packageServer({ projectRoot, outputDir });

      const appDir = join(outputDir, "compute", "default", "app");
      expect(existsSync(join(appDir, "artifact-link"))).toBe(false);
      expect(existsSync(join(projectRoot, "artifact-link"))).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "never deletes a directory the customer keeps beside the artifact",
    async () => {
      writeStandaloneProject();
      const kept = join(projectRoot, ".amplify.staging-backup");
      mkdirSync(kept, { recursive: true });
      writeFileSync(join(kept, "notes.txt"), "customer owned");

      await packageServer({ projectRoot, outputDir });

      expect(existsSync(join(kept, "notes.txt"))).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "packages a customer FILE whose name shares the staging prefix",
    async () => {
      writeStandaloneProject();
      const decoyName = ".amplify.staging-notes.txt";
      writeFileSync(join(projectRoot, decoyName), "customer owned");

      // `trace: false` isolates the concern under test — the staging-prefix skip
      // guard must not drop a real customer FILE (it skips staging DIRECTORIES
      // only). With tracing on this decoy would be pruned for the unrelated
      // reason that the entry never imports it.
      await packageServer({ projectRoot, outputDir, trace: false });

      expect(existsSync(join(projectRoot, decoyName))).toBe(true);
      const appDir = join(outputDir, "compute", "default", "app");
      expect(existsSync(join(appDir, decoyName))).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "creates missing parent directories of the output root",
    async () => {
      writeStandaloneProject();
      const nested = join(projectRoot, "build", "artifacts", ".amplify");

      const result = await packageServer({ projectRoot, outputDir: nested });

      expect(result.outputDir).toBe(nested);
      expect(existsSync(join(nested, "deployment-manifest.json"))).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "is idempotent across repeated invocations",
    async () => {
      writeStandaloneProject();

      await packageServer({ projectRoot, outputDir });
      const first = readManifest();
      await packageServer({ projectRoot, outputDir });

      expect(readManifest()).toEqual(first);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "resolves a declared server rather than inferring one",
    async () => {
      writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
      writeFile("svc/main.js", ESM_SERVER);

      const result = await packageServer({
        projectRoot,
        outputDir,
        servers: { web: { entrypoint: "svc/main.js" } },
      });

      expect(result.computeNames).toEqual(["web"]);
      const manifest = readManifest() as { compute: Record<string, unknown> };
      expect(Object.keys(manifest.compute)).toEqual(["web"]);
    },
    PACKAGE_TIMEOUT_MS,
  );
});

describe("packageServer / declared include", () => {
  it(
    "packages declared include files and directories beyond the trace",
    async () => {
      // The server selects templates at runtime through a variable path that
      // no static trace can see. `include` is the explicit packaging contract.
      writeFile(
        "package.json",
        JSON.stringify({ name: "app", type: "module" }),
      );
      writeFile(
        "server.js",
        `import http from "node:http";
import { readFileSync } from "node:fs";
const server = http.createServer((req, res) => {
  const name = req.headers["x-template"];
  res.end(readFileSync("templates/" + name, "utf8"));
});
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeFile("templates/invoices/receipt.hbs", "RECEIPT");
      writeFile("templates/reports/overview (EU).hbs", "EU");
      writeFile("locales/fr.json", "{}");
      writeFile("locales/unrelated.txt", "x");

      await packageServer({
        projectRoot,
        outputDir,
        servers: {
          api: {
            entrypoint: "server.js",
            include: ["templates", "locales/fr.json"],
          },
        },
      });

      const app = join(outputDir, "compute", "api", "app");
      expect(
        readFileSync(join(app, "templates/invoices/receipt.hbs"), "utf8"),
      ).toBe("RECEIPT");
      expect(existsSync(join(app, "templates/reports/overview (EU).hbs"))).toBe(
        true,
      );
      expect(existsSync(join(app, "locales/fr.json"))).toBe(true);
      // Only the named file, not its siblings: include is exact.
      expect(existsSync(join(app, "locales/unrelated.txt"))).toBe(false);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "packages the in-project targets of declared symlinks so links resolve in compute",
    async () => {
      // A declared symlink is recreated in the artifact, so every in-project
      // target it needs ships with it or the link dangles in compute. This
      // covers a directory link, a file link, and a descendant reached
      // through a directory link.
      writeFile(
        "package.json",
        JSON.stringify({ name: "app", type: "module" }),
      );
      writeFile(
        "server.js",
        `import http from "node:http";
const server = http.createServer((req, res) => res.end("ok"));
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeFile("editions/current/fr/today.txt", "CURRENT_FR");
      writeFile("editions/notes/active.txt", "ACTIVE_NOTE");
      writeFile("editions/selection/guide.txt", "SELECTION");
      symlinkSync(
        "editions/current",
        join(projectRoot, "current-edition"),
        "dir",
      );
      symlinkSync(
        "editions/notes/active.txt",
        join(projectRoot, "today.txt"),
        "file",
      );
      symlinkSync("editions/selection", join(projectRoot, "selected"), "dir");

      await packageServer({
        projectRoot,
        outputDir,
        servers: {
          api: {
            entrypoint: "server.js",
            include: ["current-edition", "today.txt", "selected/guide.txt"],
          },
        },
      });

      const app = join(outputDir, "compute", "api", "app");
      // Reading through each declared path follows the recreated links.
      expect(
        readFileSync(join(app, "current-edition", "fr", "today.txt"), "utf8"),
      ).toBe("CURRENT_FR");
      expect(readFileSync(join(app, "today.txt"), "utf8")).toBe("ACTIVE_NOTE");
      expect(readFileSync(join(app, "selected", "guide.txt"), "utf8")).toBe(
        "SELECTION",
      );
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "rejects a declared link whose target escapes the project",
    async () => {
      writeStandaloneProject();
      writeFileSync(join(outsideDir, "secret.txt"), "outside", "utf8");
      symlinkSync(
        join(outsideDir, "secret.txt"),
        join(projectRoot, "escape.txt"),
        "file",
      );
      await expect(
        packageServer({
          projectRoot,
          outputDir,
          servers: {
            api: { entrypoint: "server.js", include: ["escape.txt"] },
          },
        }),
      ).rejects.toThrow(/outside the project root/);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "warns when an include entry names nothing",
    async () => {
      writeStandaloneProject();
      const warnings: string[] = [];
      const original = console.warn;
      console.warn = (message?: unknown) => {
        warnings.push(String(message));
      };
      try {
        await packageServer({
          projectRoot,
          outputDir,
          servers: {
            api: { entrypoint: "server.js", include: ["missing/dir"] },
          },
        });
      } finally {
        console.warn = original;
      }
      expect(
        warnings.some((w) => w.includes('include names "missing/dir"')),
      ).toBe(true);
      expect(existsSync(join(outputDir, "deployment-manifest.json"))).toBe(
        true,
      );
    },
    PACKAGE_TIMEOUT_MS,
  );
});

describe("packageServer / conditional exports", () => {
  const conditionalDep = () => {
    writeFile(
      "node_modules/report-dep/package.json",
      JSON.stringify({
        name: "report-dep",
        exports: {
          ".": {
            "node-addons": { import: "./active.mjs", require: "./active.cjs" },
            node: { import: "./fallback.mjs", require: "./fallback.cjs" },
            default: "./fallback.mjs",
          },
        },
      }),
    );
    writeFile(
      "node_modules/report-dep/active.mjs",
      'export const flavor = "active-esm";\n',
    );
    writeFile(
      "node_modules/report-dep/active.cjs",
      'module.exports = { flavor: "active-cjs" };\n',
    );
    writeFile(
      "node_modules/report-dep/fallback.mjs",
      'export const flavor = "fallback-esm";\n',
    );
    writeFile(
      "node_modules/report-dep/fallback.cjs",
      'module.exports = { flavor: "fallback-cjs" };\n',
    );
  };

  it(
    "packages the exports branches the Node runtime selects",
    async () => {
      // Node enables `node-addons` by default, so a package that lists that
      // branch first serves it at runtime. The trace must select the same
      // entry files for both `import` and `require`.
      writeFile(
        "package.json",
        JSON.stringify({ name: "app", type: "module" }),
      );
      writeFile(
        "server.js",
        `import http from "node:http";
import { flavor } from "report-dep";
import required from "./required.cjs";
const server = http.createServer((req, res) =>
  res.end(flavor + " " + required.flavor),
);
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeFile("required.cjs", 'module.exports = require("report-dep");\n');
      conditionalDep();

      await packageServer({
        projectRoot,
        outputDir,
        servers: { api: { entrypoint: "server.js" } },
      });

      const dep = join(
        outputDir,
        "compute",
        "api",
        "app",
        "node_modules",
        "report-dep",
      );
      expect(existsSync(join(dep, "active.mjs"))).toBe(true);
      expect(existsSync(join(dep, "active.cjs"))).toBe(true);
      // `NODE_OPTIONS=--no-addons` resolves the fallback branch instead. The
      // artifact carries the union, so it loads with the add-ons flag on or
      // off.
      expect(existsSync(join(dep, "fallback.mjs"))).toBe(true);
      expect(existsSync(join(dep, "fallback.cjs"))).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "traces extra runtime conditions the deployment declares",
    async () => {
      writeFile(
        "package.json",
        JSON.stringify({ name: "app", type: "module" }),
      );
      writeFile(
        "server.js",
        `import http from "node:http";
import { flavor } from "season-dep";
const server = http.createServer((req, res) => res.end(flavor));
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeFile(
        "node_modules/season-dep/package.json",
        JSON.stringify({
          name: "season-dep",
          exports: {
            ".": {
              winter: "./special.mjs",
              node: "./plain.mjs",
              default: "./plain.mjs",
            },
          },
        }),
      );
      writeFile(
        "node_modules/season-dep/special.mjs",
        'export const flavor = "special";\n',
      );
      writeFile(
        "node_modules/season-dep/plain.mjs",
        'export const flavor = "plain";\n',
      );

      const emit = (computeName: string, conditions?: string[]) =>
        emitCompute({
          projectRoot,
          outputDir,
          computeName,
          serverEntry: "server.js",
          moduleSystem: "esm",
          ...(conditions ? { runtimeConditions: conditions } : {}),
        });
      await emit("plain");
      await emit("seasonal", ["winter"]);

      const dep = (name: string) =>
        join(outputDir, "compute", name, "app", "node_modules", "season-dep");
      expect(existsSync(join(dep("plain"), "plain.mjs"))).toBe(true);
      expect(existsSync(join(dep("plain"), "special.mjs"))).toBe(false);
      expect(existsSync(join(dep("seasonal"), "special.mjs"))).toBe(true);
      // The artifact carries the union, so it still serves a runtime that
      // does not enable the declared condition.
      expect(existsSync(join(dep("seasonal"), "plain.mjs"))).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "packages every combination of the declared runtime conditions",
    async () => {
      // The runtime may launch with any subset of the declared conditions.
      // `retail` alone selects the retail branch. The trace reaches it only by
      // resolving under that subset: resolving with all conditions or with
      // none misses it.
      writeFile(
        "package.json",
        JSON.stringify({ name: "app", type: "module" }),
      );
      writeFile(
        "server.js",
        `import http from "node:http";
import { tier } from "tiers-dep";
const server = http.createServer((req, res) => res.end(tier));
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeFile(
        "node_modules/tiers-dep/package.json",
        JSON.stringify({
          name: "tiers-dep",
          exports: {
            ".": {
              wholesale: "./wholesale.mjs",
              retail: "./retail.mjs",
              node: "./regular.mjs",
            },
          },
        }),
      );
      for (const name of ["wholesale", "retail", "regular"]) {
        writeFile(
          `node_modules/tiers-dep/${name}.mjs`,
          `export const tier = "${name}";\n`,
        );
      }

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "tiers",
        serverEntry: "server.js",
        moduleSystem: "esm",
        runtimeConditions: ["wholesale", "retail", "node"],
      });

      const dep = join(
        outputDir,
        "compute",
        "tiers",
        "app",
        "node_modules",
        "tiers-dep",
      );
      expect(existsSync(join(dep, "wholesale.mjs"))).toBe(true);
      expect(existsSync(join(dep, "retail.mjs"))).toBe(true);
      expect(existsSync(join(dep, "regular.mjs"))).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );
});

describe("packageServer / static-with-api", () => {
  function writeStaticWithApiProject(): void {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("api/server.js", ESM_SERVER);
    writeFile("dist/index.html", "<html>home</html>");
    writeFile("dist/assets/app.css", "body{}");
  }

  it(
    "orders API routes ahead of the static catch-all",
    async () => {
      writeStaticWithApiProject();

      const result = await packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Astro", hasServerCompute: false },
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
        staticAssetsDir: "dist",
      });

      expect(result.classification).toBe("static-with-api");
      const manifest = readManifest() as {
        staticAssets: string;
        routes: { source: string; target: { kind: string } }[];
      };
      expect(manifest.staticAssets).toBe("static");
      expect(manifest.routes.map((route) => route.target.kind)).toEqual([
        "compute",
        "static",
      ]);
      expect(manifest.routes[0].source).toBe("^/api(?:/.*)?$");
      expect(manifest.routes[1].source).toBe("^/.*$");
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "copies a real, non-empty static directory into the artifact's static directory",
    async () => {
      writeStaticWithApiProject();

      await packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Astro", hasServerCompute: false },
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
        staticAssetsDir: "dist",
      });

      expect(
        readFileSync(join(outputDir, "static", "index.html"), "utf8"),
      ).toContain("home");
      expect(existsSync(join(outputDir, "static", "assets", "app.css"))).toBe(
        true,
      );
      expect(existsSync(join(outputDir, "dist"))).toBe(false);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it.each(["site", "web/dist", "public"])(
    'packages a "%s" static directory under the artifact\'s static directory',
    async (staticAssetsDir) => {
      writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
      writeFile("api/server.js", ESM_SERVER);
      writeFile(`${staticAssetsDir}/index.html`, "<html>home</html>");

      await packageServer({
        projectRoot,
        outputDir,
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
        staticAssetsDir,
      });

      expect(readManifest()).toMatchObject({ staticAssets: "static" });
      expect(
        readFileSync(join(outputDir, "static", "index.html"), "utf8"),
      ).toContain("home");
      expect(existsSync(join(outputDir, staticAssetsDir))).toBe(false);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "keeps the static catch-all even when a declared prefix shadows it",
    async () => {
      writeStaticWithApiProject();

      await packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Astro", hasServerCompute: false },
        servers: { api: { entrypoint: "api/server.js", routes: ["/"] } },
        staticAssetsDir: "dist",
      });

      const manifest = readManifest() as {
        routes: { target: { kind: string } }[];
      };
      expect(manifest.routes.map((route) => route.target.kind)).toEqual([
        "compute",
        "static",
      ]);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "matches the static-plus-API manifest structure snapshot",
    async () => {
      writeStaticWithApiProject();

      await packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Astro", hasServerCompute: false },
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
        staticAssetsDir: "dist",
      });

      expect(readManifest()).toMatchSnapshot();
    },
    PACKAGE_TIMEOUT_MS,
  );

  it("fails naming the expected path when the static directory is missing", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("api/server.js", ESM_SERVER);

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Astro", hasServerCompute: false },
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
        staticAssetsDir: "dist",
      }),
    ).rejects.toThrow(join(projectRoot, "dist"));

    expect(existsSync(outputDir)).toBe(false);
  });

  it("rejects a static directory that escapes the project root", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("api/server.js", ESM_SERVER);

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Astro", hasServerCompute: false },
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
        staticAssetsDir: "../escape",
      }),
    ).rejects.toThrow(/escape|outside|project/i);

    expect(existsSync(outputDir)).toBe(false);
  });

  it("rejects a static asset symlink resolving outside the project root", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("api/server.js", ESM_SERVER);
    writeFile("dist/index.html", "<html>home</html>");
    writeFileSync(join(outsideDir, "secret.txt"), "AWS_SECRET=hunter2");
    symlinkSync(
      join(outsideDir, "secret.txt"),
      join(projectRoot, "dist", "leak.txt"),
    );

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Astro", hasServerCompute: false },
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
        staticAssetsDir: "dist",
      }),
    ).rejects.toThrow(/outside/i);

    expect(existsSync(outputDir)).toBe(false);
  });
});

describe("packageServer / framework-free static with API", () => {
  function writePlainProject(): void {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("server.js", ESM_SERVER);
    writeFile("static/index.html", "<html>home</html>");
    writeFile("static/assets/app.css", "body{}");
  }

  function plainServers() {
    return { default: { entrypoint: "server.js", routes: ["/api"] } };
  }

  it(
    "composes static output with a declared API server and no framework descriptor",
    async () => {
      writePlainProject();

      const result = await packageServer({
        projectRoot,
        outputDir,
        servers: plainServers(),
        staticAssetsDir: "static",
      });

      expect(result.classification).toBe("static-with-api");
      expect(result.computeNames).toEqual(["default"]);

      const manifest = readManifest() as {
        staticAssets: string;
        routes: { source: string; target: { kind: string } }[];
      };
      expect(manifest.staticAssets).toBe("static");
      expect(manifest.routes.map((route) => route.target.kind)).toEqual([
        "compute",
        "static",
      ]);
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "rejects the same declaration when no static directory serves the remaining paths",
    async () => {
      writePlainProject();

      await expect(
        packageServer({ projectRoot, outputDir, servers: plainServers() }),
      ).rejects.toThrow(/static directory|remove "routes"/);

      expect(existsSync(outputDir)).toBe(false);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "preserves the declared prefix ahead of a reachable static catch-all",
    async () => {
      writePlainProject();

      await packageServer({
        projectRoot,
        outputDir,
        servers: plainServers(),
        staticAssetsDir: "static",
      });

      const manifest = readManifest() as {
        routes: Record<string, unknown>[];
      };
      const [api, staticRoute] = manifest.routes;

      expect(api.source).toBe("^/api(?:/.*)?$");
      expect(new RegExp(String(api.source)).test("/api/users")).toBe(true);
      expect(new RegExp(String(api.source)).test("/api/users?x=1")).toBe(true);
      expect(new RegExp(String(api.source)).test("/apix")).toBe(false);
      expect(Object.keys(api).sort()).toEqual(["fallback", "source", "target"]);

      expect(staticRoute.source).toBe("^/.*$");
      expect(new RegExp(String(staticRoute.source)).test("/index.html")).toBe(
        true,
      );
      expect(
        readFileSync(join(outputDir, "static", "index.html"), "utf8"),
      ).toContain("home");
      expect(existsSync(join(outputDir, "static", "assets", "app.css"))).toBe(
        true,
      );
    },
    PACKAGE_TIMEOUT_MS,
  );
});

describe("packageServer / atomic failure", () => {
  it("throws the classification message and writes nothing for multi-compute", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("api/server.js", ESM_SERVER);

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Next.js", hasServerCompute: true },
        servers: { api: { entrypoint: "api/server.js" } },
        staticAssetsDir: "dist",
      }),
    ).rejects.toThrow(
      /Next\.js server compute and declared server "api".*one application server/s,
    );

    expect(existsSync(outputDir)).toBe(false);
    expect(siblingNames()).not.toContain(".amplify");
  });

  it("throws for more than one declared server without writing output", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("a/server.js", ESM_SERVER);
    writeFile("b/server.js", ESM_SERVER);

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        servers: {
          a: { entrypoint: "a/server.js" },
          b: { entrypoint: "b/server.js" },
        },
      }),
    ).rejects.toThrow(/one application server/);

    expect(existsSync(outputDir)).toBe(false);
  });

  it("propagates the ambiguous-inference error unchanged", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa" }));
    writeFile("server.js", ESM_SERVER);
    writeFile("server.mjs", ESM_SERVER);

    await expect(packageServer({ projectRoot, outputDir })).rejects.toThrow(
      /Multiple server entrypoint candidates were found: server\.js, server\.mjs\. Declare servers\.<name>\.entrypoint/,
    );

    expect(existsSync(outputDir)).toBe(false);
  });

  it("propagates the missing-entrypoint inference error unchanged", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa" }));

    await expect(packageServer({ projectRoot, outputDir })).rejects.toThrow(
      /No server entrypoint was found\. Declare servers\.<name>\.entrypoint/,
    );

    expect(existsSync(outputDir)).toBe(false);
  });

  it("leaves no output when compute emission fails", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        servers: { web: { entrypoint: "missing/server.js" } },
      }),
    ).rejects.toThrow(/was not found/);

    expect(existsSync(outputDir)).toBe(false);
  });

  it("removes a previous artifact rather than leaving a stale manifest on failure", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(
      join(outputDir, "deployment-manifest.json"),
      JSON.stringify({ version: 1, routes: [], compute: {}, staticAssets: "" }),
    );

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        servers: { web: { entrypoint: "missing/server.js" } },
      }),
    ).rejects.toThrow(/was not found/);

    expect(existsSync(join(outputDir, "deployment-manifest.json"))).toBe(false);
  });

  it("leaves no staging directory behind after a failure", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        servers: { web: { entrypoint: "missing/server.js" } },
      }),
    ).rejects.toThrow(/was not found/);

    expect(siblingNames()).toEqual(["package.json"]);
  });

  it("rejects a framework-only workload naming the framework", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Next.js", hasServerCompute: true },
      }),
    ).rejects.toThrow(/Next\.js/);

    expect(existsSync(outputDir)).toBe(false);
  });

  it("rejects static-with-api without a declared static directory", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("api/server.js", ESM_SERVER);

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        framework: { name: "Astro", hasServerCompute: false },
        servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
      }),
    ).rejects.toThrow(/static/i);

    expect(existsSync(outputDir)).toBe(false);
  });

  it("propagates an invalid server name without writing output", async () => {
    writeFile("package.json", JSON.stringify({ name: "qa", type: "module" }));
    writeFile("api/server.js", ESM_SERVER);

    await expect(
      packageServer({
        projectRoot,
        outputDir,
        servers: { Middleware: { entrypoint: "api/server.js" } },
      }),
    ).rejects.toThrow(/Invalid server name/);

    expect(existsSync(outputDir)).toBe(false);
  });
});

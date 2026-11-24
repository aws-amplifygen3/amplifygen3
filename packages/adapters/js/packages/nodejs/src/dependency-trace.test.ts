import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  TraceParseError,
  isUninstalledPackage,
  selectionFromFiles,
  traceProjectDependencies,
} from "./dependency-trace.js";

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "amplify-nodejs-trace-"));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function write(relativePath: string, contents: string): void {
  const target = join(projectRoot, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
}

describe("selectionFromFiles", () => {
  it("admits every ancestor directory of every selected file", () => {
    const selection = selectionFromFiles(
      new Set(["server.mjs", "a/b/c/deep.js", "node_modules/dep/index.js"]),
    );

    // Each ancestor on the way to a selected file is traversable.
    expect(selection.directories.has("a")).toBe(true);
    expect(selection.directories.has("a/b")).toBe(true);
    expect(selection.directories.has("a/b/c")).toBe(true);
    expect(selection.directories.has("node_modules")).toBe(true);
    expect(selection.directories.has("node_modules/dep")).toBe(true);
  });

  it("excludes directories no selected file lives under", () => {
    const selection = selectionFromFiles(
      new Set(["server.mjs", "a/b/c/deep.js"]),
    );

    expect(selection.directories.has("private")).toBe(false);
    expect(selection.directories.has("a/b/unused")).toBe(false);
    // A sibling prefix must not be admitted by a partial string match.
    expect(selection.directories.has("a/bb")).toBe(false);
  });

  it("never admits the project root itself and preserves the file set", () => {
    const files = new Set(["server.mjs"]);
    const selection = selectionFromFiles(files);

    // The root is always traversed, so it is not a member.
    expect(selection.directories.has("")).toBe(false);
    // A top-level file contributes no directory.
    expect(selection.directories.size).toBe(0);
    expect(selection.files).toBe(files);
  });

  it("handles a deep chain without dropping intermediate segments", () => {
    const selection = selectionFromFiles(new Set(["a/b/c/d/e/f/g.js"]));

    expect([...selection.directories].sort()).toEqual([
      "a",
      "a/b",
      "a/b/c",
      "a/b/c/d",
      "a/b/c/d/e",
      "a/b/c/d/e/f",
    ]);
  });

  it("is consistent when one selected path is an ancestor chain of another", () => {
    // A directory-symlink entry (bare, no slash) alongside files beneath its
    // real target must not confuse ancestor derivation.
    const selection = selectionFromFiles(
      new Set(["linklib", "reallib/mod.js", "reallib/nested/other.js"]),
    );

    expect(selection.directories.has("reallib")).toBe(true);
    expect(selection.directories.has("reallib/nested")).toBe(true);
    // The bare link entry contributes no directory of its own.
    expect(selection.directories.has("linklib")).toBe(false);
  });
});

describe("traceProjectDependencies", () => {
  it("returns the entry, its static imports, and used dependencies — not unused files", async () => {
    write(
      "server.mjs",
      `import { helper } from "./lib/helper.js";\nimport dep from "dep";\nconsole.log(helper, dep);\n`,
    );
    write("lib/helper.js", `export const helper = "h";\n`);
    write("lib/unused.js", `export const nope = 1;\n`);
    write(
      "node_modules/dep/package.json",
      '{"name":"dep","version":"1.0.0","main":"index.js"}',
    );
    write("node_modules/dep/index.js", `export default "dep";\n`);
    write("node_modules/dep/README.md", "unused doc\n");
    write(
      "node_modules/unused-dep/package.json",
      '{"name":"unused-dep","main":"index.js"}',
    );
    write("node_modules/unused-dep/index.js", `export default 1;\n`);

    const { files } = await traceProjectDependencies(projectRoot, "server.mjs");

    expect(files.has("server.mjs")).toBe(true);
    expect(files.has("lib/helper.js")).toBe(true);
    expect(files.has("node_modules/dep/index.js")).toBe(true);
    expect(files.has("node_modules/dep/package.json")).toBe(true);

    // Reachable-only: an unused sibling, an unused doc, and an unrelated
    // installed package are all absent.
    expect(files.has("lib/unused.js")).toBe(false);
    expect(files.has("node_modules/dep/README.md")).toBe(false);
    expect(files.has("node_modules/unused-dep/index.js")).toBe(false);
  });

  it("always includes the entry's governing package.json chain", async () => {
    // A `.mjs` entry needs no manifest to resolve its module system, so nft
    // omits it; the trace must still carry it so the emitter does not overwrite
    // the customer's real manifest with a synthetic one.
    write("package.json", '{"name":"customer","type":"module"}');
    write(
      "dist/server.mjs",
      `import http from "node:http";\nhttp.createServer(() => {}).listen(0);\n`,
    );

    const { files } = await traceProjectDependencies(
      projectRoot,
      "dist/server.mjs",
    );

    expect(files.has("dist/server.mjs")).toBe(true);
    expect(files.has("package.json")).toBe(true);
  });

  it("includes a required native .node addon in the traced set", async () => {
    write(
      "server.mjs",
      `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nrequire("native-dep");\n`,
    );
    write(
      "node_modules/native-dep/package.json",
      '{"name":"native-dep","version":"1.0.0","main":"index.js"}',
    );
    write(
      "node_modules/native-dep/index.js",
      `module.exports = require("./build/Release/binding.node");\n`,
    );
    write("node_modules/native-dep/build/Release/binding.node", "FAKE-NATIVE");

    const { files } = await traceProjectDependencies(projectRoot, "server.mjs");

    expect(
      files.has("node_modules/native-dep/build/Release/binding.node"),
    ).toBe(true);
  });

  it("traces the `module-sync` export branch on every builder Node version", async () => {
    // nft takes that branch when `nodeSupportsModuleSync || moduleSyncCatchall`,
    // and `nodeSupportsModuleSync` reads the BUILDER's Node major (>= 22), not
    // the runtime's. Passing the flag is what makes this closure identical on a
    // Node 20 builder; on Node 22+ it holds either way, so this pins the
    // host-independent outcome rather than the flag.
    write(
      "server.js",
      `const dep = require("msdep");\nmodule.exports = dep;\n`,
    );
    write(
      "node_modules/msdep/package.json",
      JSON.stringify({
        name: "msdep",
        version: "1.0.0",
        exports: {
          ".": {
            "module-sync": "./sync.js",
            require: "./cjs.js",
            default: "./def.js",
          },
        },
      }),
    );
    write("node_modules/msdep/sync.js", `export default "sync";\n`);
    write("node_modules/msdep/cjs.js", `module.exports = "cjs";\n`);
    write("node_modules/msdep/def.js", `module.exports = "def";\n`);

    const { files } = await traceProjectDependencies(projectRoot, "server.js");

    expect(files.has("node_modules/msdep/sync.js")).toBe(true);
    expect(files.has("node_modules/msdep/cjs.js")).toBe(true);
  });

  it("does not surface a path that escapes the project root", async () => {
    // A dependency symlinked outside the project appears only as the in-project
    // link path, never as an escaping `../` target — the copy walk's symlink
    // guard, not this function, decides whether that link is allowed.
    const outside = mkdtempSync(join(tmpdir(), "amplify-nodejs-outside-"));
    try {
      writeFileSync(join(outside, "secret.js"), 'module.exports = "secret";\n');
      write("server.js", `require("./ext.js");\n`);
      // Point an in-project file link at the outside target.
      const { symlinkSync } = await import("node:fs");
      symlinkSync(join(outside, "secret.js"), join(projectRoot, "ext.js"));

      const { files } = await traceProjectDependencies(
        projectRoot,
        "server.js",
      );

      for (const file of files) {
        expect(file.startsWith("..")).toBe(false);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not warn about an optional require of a package that is not installed", async () => {
    write("server.js", `require("debug");\n`);
    write(
      "node_modules/debug/package.json",
      '{"name":"debug","main":"index.js"}',
    );
    write(
      "node_modules/debug/index.js",
      `try { require("supports-color"); } catch {}\nmodule.exports = 1;\n`,
    );

    const { files, warnings } = await traceProjectDependencies(
      projectRoot,
      "server.js",
    );

    expect(files.has("node_modules/debug/index.js")).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("still warns when an installed package cannot be resolved", async () => {
    write("server.js", `require("broken");\n`);
    write(
      "node_modules/broken/package.json",
      '{"name":"broken","main":"missing.js"}',
    );

    const { warnings } = await traceProjectDependencies(
      projectRoot,
      "server.js",
    );

    expect(warnings.join("\n")).toContain('"broken"');
  });

  it("still warns about a missing relative file", async () => {
    write("server.js", `require("./missing.js");\n`);

    const { warnings } = await traceProjectDependencies(
      projectRoot,
      "server.js",
    );

    expect(warnings.join("\n")).toContain("./missing.js");
  });
});

describe("traceProjectDependencies — files the trace cannot read", () => {
  it("fails on a TypeScript module reached from the entry, naming the file and the cause", async () => {
    write("server.js", `import "./app.ts";\n`);
    write(
      "app.ts",
      `import pad from "left-pad";\nexport function greet(name: string): string { return pad(name, 5); }\n`,
    );
    write(
      "node_modules/left-pad/package.json",
      '{"name":"left-pad","main":"index.js"}',
    );
    write("node_modules/left-pad/index.js", "module.exports = (s) => s;\n");
    write("package.json", '{"type":"module"}');

    const failure = await traceProjectDependencies(
      projectRoot,
      "server.js",
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(TraceParseError);
    const message = (failure as Error).message;
    expect(message).toContain("app.ts");
    expect(message).toContain("TypeScript");
    expect(message).toContain("Compile the server first");
  });

  it("fails on a JavaScript file with a syntax error, without the TypeScript advice", async () => {
    write("server.js", `require("./broken.js");\n`);
    write("broken.js", "module.exports = {;\n");

    const failure = await traceProjectDependencies(
      projectRoot,
      "server.js",
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(TraceParseError);
    const message = (failure as Error).message;
    expect(message).toContain("broken.js");
    expect(message).toContain("syntax error");
    expect(message).not.toContain("TypeScript");
  });

  it("reports each unreadable file once, although nft tries two module systems", async () => {
    write("server.js", `require("./a.ts"); require("./b.ts");\n`);
    write("a.ts", "export const a: number = 1;\n");
    write("b.ts", "export const b: number = 2;\n");

    const failure = (await traceProjectDependencies(
      projectRoot,
      "server.js",
    ).then(
      () => null,
      (e: unknown) => e,
    )) as Error;

    expect(failure.message).toMatch(/2 files/);
    expect(failure.message.match(/a\.ts/g)).toHaveLength(1);
  });

  it("keeps a parse failure on a non-source file as a warning and still packages it", async () => {
    // nft "parses" every file in the closure: a LICENSE read with fs, a native
    // addon, a JSON file. None of them carries imports.
    write(
      "server.js",
      `require("fs").readFileSync(__dirname + "/LICENSE");\n` +
        `require("./build/Release/binding.node");\n` +
        `require("./data.json");\n`,
    );
    write("LICENSE", "MIT License\nCopyright (c) someone\n");
    write("build/Release/binding.node", "\x7fELF not an addon {{{");
    write("data.json", '{"a":1}');

    const { files, warnings } = await traceProjectDependencies(
      projectRoot,
      "server.js",
    );

    expect(files.has("LICENSE")).toBe(true);
    expect(files.has("build/Release/binding.node")).toBe(true);
    expect(files.has("data.json")).toBe(true);
    expect(warnings.join("\n")).toContain("LICENSE");
  });

  it("still only warns for an unresolved dynamic reference", async () => {
    write("server.js", `require(process.env.PLUGIN);\n`);

    const { warnings } = await traceProjectDependencies(
      projectRoot,
      "server.js",
    );

    expect(Array.isArray(warnings)).toBe(true);
  });
});

describe("isUninstalledPackage", () => {
  it("is true only for a bare specifier with no installed package directory", () => {
    write("node_modules/@scope/pkg/package.json", '{"name":"@scope/pkg"}');
    const parent = join(projectRoot, "server.js");

    expect(isUninstalledPackage("absent", parent)).toBe(true);
    expect(isUninstalledPackage("@scope/absent/sub", parent)).toBe(true);
    expect(isUninstalledPackage("@scope/pkg/sub", parent)).toBe(false);
    expect(isUninstalledPackage("./absent", parent)).toBe(false);
    expect(isUninstalledPackage("#internal", parent)).toBe(false);
    expect(isUninstalledPackage("fs", parent)).toBe(false);
    expect(isUninstalledPackage("\x1a", parent)).toBe(false);
  });
});

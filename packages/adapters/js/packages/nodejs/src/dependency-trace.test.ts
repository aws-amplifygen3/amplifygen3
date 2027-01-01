import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  extractStringLiterals,
  normalizeForTrace,
  scanModuleLiterals,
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

const JOIN_SEGMENTS_CHUNK =
  '"use strict";const e=require("node:fs"),n=require("node:path"),o=require("node:url");var t="undefined"!=typeof document?document.currentScript:null,r="undefined"==typeof document||"object"==typeof module&&null!==module&&"function"==typeof module.require;const u=o.fileURLToPath(new URL("../client/",r?require("url").pathToFileURL(__filename).href:t&&"SCRIPT"===t.tagName.toUpperCase()&&t.src||new URL("page.cjs",document.baseURI).href));module.exports=()=>e.readFileSync(n.join(u,"invoices","receipt.hbs"),"utf8");\n';
const PAGE_CHUNK =
  '"use strict";const e=require("node:fs"),t=require("./mail-paths.cjs");var n="undefined"!=typeof document?document.currentScript:null,o="undefined"==typeof document||"object"==typeof module&&null!==module&&"function"==typeof module.require;const r=e.readFileSync(new URL("REVISION",o?require("url").pathToFileURL(__filename).href:n&&"SCRIPT"===n.tagName.toUpperCase()&&n.src||new URL("page.cjs",document.baseURI).href),"utf8");module.exports=()=>e.readFileSync(new URL("receipt.hbs",t.mailRoot),"utf8")+r;\n';
const MAIL_PATHS_CHUNK =
  '"use strict";var e="undefined"!=typeof document?document.currentScript:null,t="undefined"==typeof document||"object"==typeof module&&null!==module&&"function"==typeof module.require;const o=new URL("../client/mail/",t?require("url").pathToFileURL(__filename).href:e&&"SCRIPT"===e.tagName.toUpperCase()&&e.src||new URL("mail-paths.cjs",document.baseURI).href);exports.mailRoot=o;\n';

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
  it("covers every combination of declared condition sets past the limit", async () => {
    // Two contributors declare three extra conditions each, and their union
    // of six is past the five the trace enumerates. The trace cannot cover
    // every flag combination, but a runtime launches with a declared set (or
    // several together), so each such union must find its branch.
    write(
      "node_modules/price-book/package.json",
      JSON.stringify({
        name: "price-book",
        exports: {
          ".": {
            "archive-prices": "./archive.mjs",
            "current-prices": "./current.mjs",
            node: "./regular.mjs",
          },
        },
      }),
    );
    for (const name of ["archive", "current", "regular"]) {
      write(
        `node_modules/price-book/${name}.mjs`,
        `export default "${name}";\n`,
      );
    }
    write(
      "server.mjs",
      `import price from "price-book";\nexport default price;\n`,
    );
    const current = ["current-prices", "current-locale", "current-layout"];
    const archive = ["archive-prices", "archive-locale", "archive-layout"];

    const grouped = await traceProjectDependencies(
      projectRoot,
      "server.mjs",
      [...current, ...archive],
      undefined,
      [current, archive],
    );
    expect(grouped.files.has("node_modules/price-book/current.mjs")).toBe(true);
    expect(grouped.files.has("node_modules/price-book/archive.mjs")).toBe(true);
    expect(grouped.files.has("node_modules/price-book/regular.mjs")).toBe(true);
    expect(
      grouped.warnings.some((warning) =>
        warning.includes("every combination of the declared condition sets"),
      ),
    ).toBe(true);

    // Without groups the union collapses to all-or-none: the current branch
    // is shadowed by the archive key under the full set and never selected.
    const flat = await traceProjectDependencies(projectRoot, "server.mjs", [
      ...archive,
      ...current,
    ]);
    expect(flat.files.has("node_modules/price-book/current.mjs")).toBe(false);
  });

  it("resolves bare literal reads from the application working directory", async () => {
    // The built SSR module lives in dist/server/, two levels from the files
    // its bare literals name. Those reads resolve against the process's
    // working directory at runtime, so the trace resolves them there too.
    write(
      "dist/server/handler.mjs",
      `import fs from "node:fs/promises";
export const read = () => fs.readFile("data/copy.txt", "utf8");
export const dot = () => fs.readFile("./text/dot.txt", "utf8");
`,
    );
    write("data/copy.txt", "copy\n");
    write("text/dot.txt", "dot\n");

    const { files } = await traceProjectDependencies(
      projectRoot,
      "dist/server/handler.mjs",
    );

    expect(files.has("data/copy.txt")).toBe(true);
    expect(files.has("text/dot.txt")).toBe(true);
  });

  it("resolves process-anchored reads from a nominated working directory", async () => {
    // The app launches in its workspace directory, so path.resolve and
    // process.cwd() joins anchor there, not at the Amplify project root.
    write(
      "apps/store/dist/server/handler.mjs",
      `import fs from "node:fs/promises";
import path from "node:path";
export const read = () =>
  fs.readFile(path.resolve("prices/resolve.txt"), "utf8");
export const join = () =>
  fs.readFile(path.join(process.cwd(), "documents", "join.txt"), "utf8");
`,
    );
    write("apps/store/prices/resolve.txt", "resolved\n");
    write("apps/store/documents/join.txt", "joined\n");

    const workspace = await traceProjectDependencies(
      projectRoot,
      "apps/store/dist/server/handler.mjs",
      undefined,
      "apps/store",
    );
    expect(workspace.files.has("apps/store/prices/resolve.txt")).toBe(true);
    expect(workspace.files.has("apps/store/documents/join.txt")).toBe(true);

    const rootAnchored = await traceProjectDependencies(
      projectRoot,
      "apps/store/dist/server/handler.mjs",
    );
    expect(rootAnchored.files.has("apps/store/prices/resolve.txt")).toBe(false);
  });

  it("anchors a dependency's cwd-joined require at the working directory", async () => {
    // Dependency sources skip the first-party literal sweep, so only nft's
    // own analysis sees this require. It must evaluate process.cwd() where
    // the launcher starts the app.
    write(
      "apps/store/server.mjs",
      `import { readConfig } from "config-reader";
export const run = () => readConfig();
`,
    );
    write(
      "node_modules/config-reader/package.json",
      '{"name":"config-reader","version":"1.0.0","main":"index.js"}',
    );
    write(
      "node_modules/config-reader/index.js",
      `const path = require("path");
module.exports.readConfig = () =>
  require(path.join(process.cwd(), "config", "app.js"));
`,
    );
    write("apps/store/config/app.js", "module.exports = {};\n");

    const anchored = await traceProjectDependencies(
      projectRoot,
      "apps/store/server.mjs",
      undefined,
      "apps/store",
    );
    expect(anchored.files.has("apps/store/config/app.js")).toBe(true);
  });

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

describe("traceProjectDependencies — Node ESM specifier semantics", () => {
  it("traces a relative import carrying a query, the way the runtime strips it", async () => {
    write(
      "server.mjs",
      `import { render } from "./dist/entry-server.js?revision=release";\nrender();\n`,
    );
    write("dist/entry-server.js", `export function render() {}\n`);
    write("dist/package.json", '{"type":"module"}');

    const { files, warnings } = await traceProjectDependencies(
      projectRoot,
      "server.mjs",
    );

    expect(files.has("dist/entry-server.js")).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("decodes percent-escapes in a relative import, and traces the target's own imports", async () => {
    write(
      "server.mjs",
      `import { tax } from "./parts/sales%20tax.mjs";\nconsole.log(tax);\n`,
    );
    write(
      "parts/sales tax.mjs",
      `import { rate } from "./rate.mjs";\nexport const tax = rate;\n`,
    );
    write("parts/rate.mjs", "export const rate = 0.1;\n");

    const { files, warnings } = await traceProjectDependencies(
      projectRoot,
      "server.mjs",
    );

    expect(files.has("parts/sales tax.mjs")).toBe(true);
    // The decoded file was parsed, so its own import chain is in the closure.
    expect(files.has("parts/rate.mjs")).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("keeps require()'s literal lookup: a query suffix in CJS stays unresolved", async () => {
    write("server.js", `require("./helper.js?raw");\n`);
    write("helper.js", 'require("./secret-chain.js");\nmodule.exports = 1;\n');
    write("secret-chain.js", "module.exports = 2;\n");

    const { files, warnings } = await traceProjectDependencies(
      projectRoot,
      "server.js",
    );

    // require("./helper.js?raw") throws at runtime, and the warning says so.
    // The literal scan may package the named file (adds-only), but the file
    // is never resolved as a module, so its own imports stay out.
    expect(warnings.join("\n")).toContain("./helper.js?raw");
    expect(files.has("secret-chain.js")).toBe(false);
  });

  it("still warns when the query-stripped import names nothing", async () => {
    write("server.mjs", `import "./missing.js?v=1";\n`);

    const { files, warnings } = await traceProjectDependencies(
      projectRoot,
      "server.mjs",
    );

    expect(files.has("missing.js")).toBe(false);
    expect(warnings.join("\n")).toContain("./missing.js?v=1");
  });

  it("analyzes a module whose only imports are top-level await import()", async () => {
    write(
      "server.mjs",
      `const http = await import("node:http");\n` +
        `const { greet } = await import("./greet.mjs");\n` +
        `http.createServer((req, res) => res.end(greet())).listen(process.env.PORT);\n`,
    );
    write("greet.mjs", `export function greet() { return "ready"; }\n`);

    const { files } = await traceProjectDependencies(projectRoot, "server.mjs");

    expect(files.has("server.mjs")).toBe(true);
    expect(files.has("greet.mjs")).toBe(true);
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

describe("traceProjectDependencies — Vite CommonJS interop shapes", () => {
  // Verbatim `vite build --ssr` output with CommonJS format: the
  // import.meta.url shim Vite 6 and 7 emit (Rollup), and the __toESM default
  // interop Vite 8 emits (Rolldown). Each reads a runtime asset the compute
  // must package.
  it("traces an asset behind Rollup's import.meta.url CommonJS shim", async () => {
    write("dist/client/index.html", "<html>template</html>\n");
    write(
      "dist/server/entry.cjs",
      `"use strict";
const node_fs = require("node:fs");
var _documentCurrentScript = typeof document !== "undefined" ? document.currentScript : null;
var _isNode = typeof document === "undefined" || typeof module === "object" && module !== null && typeof module.require === "function";
const entryUrl = {
  fetch() {
    const html = node_fs.readFileSync(new URL("../client/index.html", _isNode ? require("url").pathToFileURL(__filename).href : _documentCurrentScript && _documentCurrentScript.tagName.toUpperCase() === "SCRIPT" && _documentCurrentScript.src || new URL("entry.cjs", document.baseURI).href), "utf8");
    return html;
  }
};
module.exports = entryUrl;
`,
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    expect(result.files).toContain("dist/client/index.html");
  });

  it("traces an asset behind Rolldown's __toESM default path interop", async () => {
    write("dist/client/index.html", "<html>template</html>\n");
    write(
      "dist/server/entry.cjs",
      `var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
	if (from && typeof from === "object" || typeof from === "function") {
		for (let key of __getOwnPropNames(from)) if (!__hasOwnProp.call(to, key) && key !== except) {
			desc = __getOwnPropDesc(from, key);
			__defProp(to, key, {
				get: desc && desc.get && !desc.configurable ? desc.get : () => from[key],
				enumerable: !desc || desc.enumerable
			});
		}
	}
	return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ? __defProp(target, "default", {
	value: mod,
	enumerable: true
}) : target, mod));
let node_fs = require("node:fs");
let node_path = require("node:path");
node_path = __toESM(node_path, 1);
var entry_default = { fetch() {
	const html = (0, node_fs.readFileSync)(node_path.default.join(__dirname, "../client/index.html"), "utf8");
	return html;
} };
module.exports = entry_default;
`,
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    expect(result.files).toContain("dist/client/index.html");
  });

  it("traces the ESM import.meta.url and CommonJS __dirname spellings", async () => {
    write("dist/client/index.html", "<html>template</html>\n");
    write(
      "dist/server/esm.mjs",
      `import { readFileSync } from "node:fs";
export default () => readFileSync(new URL("../client/index.html", import.meta.url), "utf8");
`,
    );
    write(
      "dist/server/named.cjs",
      `"use strict";
const node_fs = require("node:fs");
const path = require("node:path");
module.exports = () => node_fs.readFileSync(path.join(__dirname, "../client/index.html"), "utf8");
`,
    );
    for (const entry of ["dist/server/esm.mjs", "dist/server/named.cjs"]) {
      const result = await traceProjectDependencies(projectRoot, entry);
      expect(result.files).toContain("dist/client/index.html");
    }
  });
});

describe("normalizeForTrace", () => {
  it("leaves unrelated sources untouched", () => {
    const source = `const x = require("left-pad");\nmodule.exports = x;\n`;
    expect(normalizeForTrace(source)).toBe(source);
  });

  it("keeps the Node branch of the import.meta.url shim", () => {
    const normalized = normalizeForTrace(
      `new URL("../a.html", _isNode ? require("url").pathToFileURL(__filename).href : _documentCurrentScript && _documentCurrentScript.tagName.toUpperCase() === "SCRIPT" && _documentCurrentScript.src || new URL("e.cjs", document.baseURI).href)`,
    );
    expect(normalized).toBe(
      `new URL("../a.html", require("url").pathToFileURL(__filename).href)`,
    );
  });

  it("drops the __toESM reassignment and the .default member", () => {
    const normalized = normalizeForTrace(
      `let node_path = require("node:path");\nnode_path = __toESM(node_path, 1);\nconst p = node_path.default.join(__dirname, "../client/index.html");\n`,
    );
    expect(normalized).toContain("node_path = node_path;");
    expect(normalized).toContain(
      `node_path.join(__dirname, "../client/index.html")`,
    );
  });
});

describe("traceProjectDependencies — minified CommonJS output", () => {
  // Verbatim `vite build --ssr` output with CommonJS format and a minifier:
  // Terser on Vite 7 rewrites the import.meta.url shim (operand swaps,
  // renamed locals), and Vite 8's minifiers rename the interop helper and
  // emit backtick strings. The asset's relative string literal survives
  // every minifier, so the trace reads it directly.
  it("traces the template behind Vite 7's Terser-minified url shim", async () => {
    write("dist/client/index.html", "<html>template</html>\n");
    write(
      "dist/server/entry.cjs",
      `"use strict";const e=require("node:fs");var t="undefined"!=typeof document?document.currentScript:null,n="undefined"==typeof document||"object"==typeof module&&null!==module&&"function"==typeof module.require;const o={fetch(){const o=e.readFileSync(new URL("../client/index.html",n?require("url").pathToFileURL(__filename).href:t&&"SCRIPT"===t.tagName.toUpperCase()&&t.src||new URL("entry-url.cjs",document.baseURI).href),"utf8");return new Response(o,{headers:{"content-type":"text/html"}})}};module.exports=o;
`,
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    expect(result.files).toContain("dist/client/index.html");
  });

  it("traces the template behind Vite 8's Terser-minified path interop", async () => {
    write("dist/client/index.html", "<html>template</html>\n");
    write(
      "dist/server/entry.cjs",
      `var e=Object.create,t=Object.defineProperty,r=Object.getOwnPropertyDescriptor,n=Object.getOwnPropertyNames,o=Object.getPrototypeOf,l=Object.prototype.hasOwnProperty;let a=require("node:fs"),c=require("node:path");var u,f,p;f=1,p=null!=(u=c)?e(o(u)):{},c=((e,o,a,c)=>{if(o&&"object"==typeof o||"function"==typeof o)for(let u of n(o))l.call(e,u)||u===a||(c=r(o,u),t(e,u,{get:c&&c.get&&!c.configurable?c.get:()=>o[u],enumerable:!c||c.enumerable}));return e})(!f&&u&&u.__esModule&&l.call(u,"default")?p:t(p,"default",{value:u,enumerable:!0}),u);var d={fetch(){const e=(0,a.readFileSync)(c.default.join(__dirname,"../client/index.html"),"utf8");return new Response(e,{headers:{"content-type":"text/html"}})}};module.exports=d;
`,
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    expect(result.files).toContain("dist/client/index.html");
  });

  it("traces the template behind Vite 8's default-minified backtick strings", async () => {
    write("dist/client/index.html", "<html>template</html>\n");
    write(
      "dist/server/entry.cjs",
      'var e=Object.create,t=Object.defineProperty,n=Object.getOwnPropertyDescriptor,r=Object.getOwnPropertyNames,i=Object.getPrototypeOf,a=Object.prototype.hasOwnProperty,o=(e,i,o,s)=>{if(i&&typeof i==`object`||typeof i==`function`)for(let c of r(i))!a.call(e,c)&&c!==o&&(s=n(i,c),t(e,c,{get:s&&s.get&&!s.configurable?s.get:()=>i[c],enumerable:!s||s.enumerable}));return e},s=(n,r,s)=>(s=n==null?{}:e(i(n)),o(r||!n||!n.__esModule||!a.call(n,`default`)?t(s,`default`,{value:n,enumerable:!0}):s,n));let c=require("node:fs"),l=require("node:path");l=s(l,1);var u={fetch(){let e=(0,c.readFileSync)(l.default.join(__dirname,`../client/index.html`),`utf8`);return new Response(e,{headers:{"content-type":`text/html`}})}};module.exports=u;\n',
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    expect(result.files).toContain("dist/client/index.html");
  });

  it("does not add files for dynamic or non-existing literals", async () => {
    write(
      "dist/server/entry.mjs",
      'const page = "a";\nexport default () => new URL(`../pages/${page}.html`, import.meta.url) + new URL("../missing.html", import.meta.url);\n',
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.mjs",
    );
    expect([...result.files].filter((file) => file.includes("pages"))).toEqual(
      [],
    );
  });

  // Verbatim `vite build --ssr` output on Vite 7.3.8 (CommonJS, Terser): a
  // directory URL composed as another URL's base, a relative name without a
  // leading dot resolved against that base, and an imported path constant
  // (inlined by the minifier) whose filename contains an apostrophe. No
  // `./`-prefixed literal appears near any `new URL(`, so only the
  // shape-independent literal scan recovers these.
  it("traces assets read through composed URLs, dotless names and path constants (Vite 7 Terser output)", async () => {
    write("dist/client/index.html", "<html>template</html>\n");
    write("dist/client/views/catalog.html", "<ul>catalog</ul>\n");
    write("dist/client/it's note.txt", "note\n");
    write(
      "dist/server/entry.cjs",
      `"use strict";const e=require("node:fs");var t="undefined"!=typeof document?document.currentScript:null,n="undefined"==typeof document||"object"==typeof module&&null!==module&&"function"==typeof module.require;const r=new URL("../client/",n?require("url").pathToFileURL(__filename).href:t&&"SCRIPT"===t.tagName.toUpperCase()&&t.src||new URL("entry.cjs",document.baseURI).href),o=e.readFileSync(new URL("index.html",r),"utf8"),u=e.readFileSync(new URL("views/catalog.html",new URL("../client/",n?require("url").pathToFileURL(__filename).href:t&&"SCRIPT"===t.tagName.toUpperCase()&&t.src||new URL("entry.cjs",document.baseURI).href)),"utf8"),c=e.readFileSync(new URL("../client/it's note.txt",n?require("url").pathToFileURL(__filename).href:t&&"SCRIPT"===t.tagName.toUpperCase()&&t.src||new URL("entry.cjs",document.baseURI).href),"utf8");module.exports=e=>new Response(o+u+c,{headers:{"content-type":"text/html"}});
`,
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    expect(result.files).toContain("dist/client/index.html");
    expect(result.files).toContain("dist/client/views/catalog.html");
    expect(result.files).toContain("dist/client/it's note.txt");
  });

  // Verbatim `vite build --ssr` output on Vite 7.3.8 (CommonJS, Terser): a
  // second-level composed directory ("templates/" against the "../client/"
  // base), an extensionless leaf ("VERSION" under "meta/") and a
  // percent-encoded directory base ("art%20dir/").
  it("traces chained directory bases, extensionless leaves and encoded bases (Vite 7 Terser output)", async () => {
    write("dist/client/templates/index.html", "<html>shop</html>\n");
    write("dist/client/meta/VERSION", "2026.12\n");
    write("dist/client/art dir/piece.txt", "art\n");
    write(
      "dist/server/page.cjs",
      '"use strict";const e=require("node:fs");var t="undefined"!=typeof document?document.currentScript:null,n="undefined"==typeof document||"object"==typeof module&&null!==module&&"function"==typeof module.require;const r=new URL("../client/",n?require("url").pathToFileURL(__filename).href:t&&"SCRIPT"===t.tagName.toUpperCase()&&t.src||new URL("page.cjs",document.baseURI).href),u=new URL("index.html",new URL("templates/",r)),o=new URL("VERSION",new URL("meta/",r)),c=new URL("piece.txt",new URL("art%20dir/",r));module.exports=()=>e.readFileSync(u,"utf8")+e.readFileSync(o,"utf8")+e.readFileSync(c,"utf8");\n',
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/page.cjs",
    );
    expect(result.files).toContain("dist/client/templates/index.html");
    expect(result.files).toContain("dist/client/meta/VERSION");
    expect(result.files).toContain("dist/client/art dir/piece.txt");
  });

  it("packages a bare extensionless sibling a literal names", async () => {
    // `new URL("REVISION", import.meta.url)` beside the entry: the bare word
    // names a real file next to the reading module (adds-only, so a word
    // that merely matches costs bytes, never correctness).
    write("dist/server/REVISION", "rev-13\n");
    write(
      "dist/server/entry.mjs",
      'export default () => new URL("REVISION", import.meta.url);\n',
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.mjs",
    );
    expect(result.files).toContain("dist/server/REVISION");
  });

  // Verbatim Vite 7.3.8 output (CommonJS, Terser): the receipt path is
  // assembled with `join(clientDir, "invoices", "receipt.hbs")`, a variable
  // base followed by ordinary literal segments.
  it("composes consecutive literal join() arguments (Vite 7 Terser output)", async () => {
    write("dist/client/invoices/receipt.hbs", "RECEIPT\n");
    write("dist/server/page.cjs", JOIN_SEGMENTS_CHUNK);
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/page.cjs",
    );
    expect(result.files).toContain("dist/client/invoices/receipt.hbs");
  });

  // Verbatim Vite 7.3.8 output (CommonJS, Terser with `format.ascii_only`)
  // of an invoice handler that builds each template path with `join`. One
  // argument is a nested call, one file name carries parentheses, and the
  // localized names arrive as `\xe9` escapes.
  const INVOICE_SHOP_CHUNK =
    '"use strict";const e=require("./paths.cjs"),r=require("node:path"),i=require("node:fs");require("node:url");module.exports=s=>{const n=new URL(s.url).pathname;let t;if("/receipt"===n)t=r.join(e.clientDir,"invoices","receipt.hbs");else if("/returns"===n)t=r.join(e.getClientDir(),"returns","label.hbs");else if("/eu"===n)t=r.join(e.clientDir,"reports","overview (EU).hbs");else{if("/resume"!==n)return new Response("INVOICE_SHOP");t=r.join(e.clientDir,"factur\\xe9s","r\\xe9sum\\xe9.hbs")}return new Response(i.readFileSync(t,"utf8"))};\n';
  const PATHS_CHUNK =
    '"use strict";const e=require("node:url"),r=require("node:path");const t=r.dirname(e.fileURLToPath(require("url").pathToFileURL(__filename).href)),n=r.resolve(t,"../client");exports.clientDir=n;exports.getClientDir=()=>n;\n';

  it("composes segments after a nested-call base, parentheses in a name, and ascii_only escapes", async () => {
    write("dist/client/returns/label.hbs", "RETURN_LABEL\n");
    write("dist/client/reports/overview (EU).hbs", "EU_OVERVIEW\n");
    write("dist/client/facturés/résumé.hbs", "RESUME\n");
    write("dist/server/paths.cjs", PATHS_CHUNK);
    write("dist/server/page.cjs", INVOICE_SHOP_CHUNK);
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/page.cjs",
    );
    expect(result.files).toContain("dist/client/returns/label.hbs");
    expect(result.files).toContain("dist/client/reports/overview (EU).hbs");
    expect(result.files).toContain("dist/client/facturés/résumé.hbs");
  });

  it("never composes a path spelled inside a comment", async () => {
    // The file's only mention is a path.join call in a documentation comment.
    // Packaging it would grow the artifact even though nothing breaks.
    write("examples/orders.csv", "a,b\n");
    write(
      "server.mjs",
      "// Documentation sample: path.join(base, 'examples', 'orders.csv')\nexport default () => new Response('IN_MEMORY');\n",
    );
    const result = await traceProjectDependencies(projectRoot, "server.mjs");
    expect(result.files).not.toContain("examples/orders.csv");
  });

  it("does not compose literal segments split by a variable", async () => {
    write("dist/server/stray.hbs", "nope\n");
    write(
      "dist/server/entry.cjs",
      '"use strict";const p=require("node:path");module.exports=(d)=>p.join("dist", d, "stray.hbs");\n',
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    // "stray.hbs" beside the entry is still a plain literal match. No
    // composite ("dist/stray.hbs") is invented across the variable.
    expect([...result.files].filter((f) => f.includes("stray"))).toEqual([
      "dist/server/stray.hbs",
    ]);
  });

  it("resolves a Windows-authored backslash directory URL on every OS", async () => {
    // `new URL("..\\client\\print-forms\\", import.meta.url)` works at
    // runtime on Linux too: the URL constructor treats backslashes as
    // slashes. The scan must resolve it the same way.
    write("dist/client/print-forms/invoice.hbs", "INVOICE\n");
    write(
      "dist/server/page.cjs",
      '"use strict";const f=require("node:fs");const forms=new URL("..\\\\client\\\\print-forms\\\\",require("url").pathToFileURL(__filename).href);module.exports=()=>f.readFileSync(new URL("invoice.hbs",forms),"utf8");\n',
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/page.cjs",
    );
    expect(result.files).toContain("dist/client/print-forms/invoice.hbs");
  });

  it("composes discovered directories even when many real directories exist", async () => {
    // 70 per-route data/ directories are legitimate discoveries, and the
    // localized mail path composed after them must still resolve. The scan
    // bounds filesystem lookups, not the number of discovered directories.
    write("dist/client/mail/en/receipt.hbs", "RECEIPT\n");
    write(
      "dist/server/mail-paths.cjs",
      '"use strict";exports.mailRoot=new URL("../client/mail/",require("url").pathToFileURL(__filename).href);\n',
    );
    const requires = [];
    for (let route = 1; route <= 70; route++) {
      write(`dist/server/routes/route-${route}/data/tariff.csv`, "rate\n");
      write(
        `dist/server/routes/route-${route}/index.cjs`,
        route === 1
          ? '"use strict";const p=require("../../mail-paths.cjs"),f=require("node:fs");const t=f.readFileSync(new URL("tariff.csv",new URL("./data/",require("url").pathToFileURL(__filename).href)),"utf8");exports.route=()=>f.readFileSync(new URL("receipt.hbs",new URL("en/",p.mailRoot)),"utf8")+t;\n'
          : `"use strict";const f=require("node:fs");const t=f.readFileSync(new URL("tariff.csv",new URL("./data/",require("url").pathToFileURL(__filename).href)),"utf8");exports.route=()=>"s${route}:"+t;\n`,
      );
      requires.push(`require("./routes/route-${route}/index.cjs")`);
    }
    write(
      "dist/server/page.cjs",
      `"use strict";const routes=[${requires.join(",")}];module.exports=()=>routes.map((m)=>m.route()).join("|");\n`,
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/page.cjs",
    );
    expect(result.files).toContain("dist/client/mail/en/receipt.hbs");
    expect(result.files).toContain(
      "dist/server/routes/route-70/data/tariff.csv",
    );
    expect(result.warnings).toEqual([]);
  });

  it("keeps resolving composed bases across 70 per-route chunk directories", async () => {
    // One chunk directory per route. The traced modules' own directories are
    // bases from the start, not directories the scan has to discover.
    write("dist/client/mail/receipt.hbs", "RECEIPT\n");
    write(
      "dist/server/chunks/mail-paths/index.cjs",
      '"use strict";exports.mailRoot=new URL("../../../client/mail/",require("url").pathToFileURL(__filename).href);\n',
    );
    const requires = [];
    for (let route = 1; route <= 70; route++) {
      write(
        `dist/server/chunks/route-${route}/index.cjs`,
        route === 1
          ? '"use strict";const p=require("../mail-paths/index.cjs"),f=require("node:fs");exports.route=()=>f.readFileSync(new URL("receipt.hbs",p.mailRoot),"utf8");\n'
          : `"use strict";exports.route=()=>"section-${route}";\n`,
      );
      requires.push(`require("./chunks/route-${route}/index.cjs")`);
    }
    write(
      "dist/server/page.cjs",
      `"use strict";const routes=[${requires.join(",")}];module.exports=()=>routes.map((m)=>m.route()).join("|");\n`,
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/page.cjs",
    );
    expect(result.files).toContain("dist/client/mail/receipt.hbs");
  });

  // Verbatim `vite build --ssr` output on Vite 7.3.8 (CommonJS, Terser), with
  // a function-valued manualChunks splitting the directory base (mail-paths)
  // from the file name that reads against it (page), plus an extensionless
  // sibling read beside the entry.
  it("traces a base and file name split across output chunks (Vite 7 Terser output)", async () => {
    write("dist/client/mail/receipt.hbs", "RECEIPT\n");
    write("dist/server/REVISION", "rev-13\n");
    write("dist/server/page.cjs", PAGE_CHUNK);
    write("dist/server/mail-paths.cjs", MAIL_PATHS_CHUNK);
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/page.cjs",
    );
    expect(result.files).toContain("dist/client/mail/receipt.hbs");
    expect(result.files).toContain("dist/server/REVISION");
  });

  it("traces a literal carrying a query suffix the way the runtime strips it", async () => {
    write("dist/client/page.html", "<html>page</html>\n");
    write(
      "dist/server/entry.cjs",
      '"use strict";const f=require("node:fs");module.exports=()=>f.readFileSync(new URL("../client/page.html?v=release",require("url").pathToFileURL(__filename).href),"utf8");\n',
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    expect(result.files).toContain("dist/client/page.html");
  });

  it("traces an asset whose path constant lives in another module", async () => {
    write("dist/client/banner.txt", "banner\n");
    write(
      "dist/server/paths.cjs",
      '"use strict";exports.BANNER="../client/banner.txt";\n',
    );
    write(
      "dist/server/entry.cjs",
      '"use strict";const p=require("./paths.cjs"),f=require("node:fs");module.exports=()=>f.readFileSync(new URL(p.BANNER,require("url").pathToFileURL(__filename).href),"utf8");\n',
    );
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/server/entry.cjs",
    );
    expect(result.files).toContain("dist/client/banner.txt");
  });

  it("keeps the literal sweep out of dependency sources", async () => {
    // The same coincidental literal in a dependency adds nothing: installed
    // modules keep the narrow byte-probed scan.
    write("dist/views/catalog.html", "<ul>catalog</ul>\n");
    write(
      "node_modules/widget/package.json",
      '{ "name": "widget", "main": "index.js" }\n',
    );
    write(
      "node_modules/widget/index.js",
      'module.exports = "views/catalog.html";\n',
    );
    write("dist/entry.cjs", 'require("widget");\n');
    const result = await traceProjectDependencies(
      projectRoot,
      "dist/entry.cjs",
    );
    expect(result.files).toContain("node_modules/widget/index.js");
    expect([...result.files].filter((file) => file.includes("views"))).toEqual(
      [],
    );
  });
});

describe("extractStringLiterals", () => {
  it("reads every quote style and decodes escapes", () => {
    expect(
      extractStringLiterals(
        `const a = "it\\'s a \\u0070ath", b = 'x\\x41.txt', c = \`plain.html\`;`,
      ),
    ).toEqual(["it's a path", "xA.txt", "plain.html"]);
  });

  it("keeps a literal containing the other quote characters whole", () => {
    expect(extractStringLiterals(`f("../client/it's note.txt")`)).toEqual([
      "../client/it's note.txt",
    ]);
  });

  it("drops a template once it turns dynamic but lexes its expressions", () => {
    expect(
      extractStringLiterals("const u = `../pages/${load('inner.html')}.html`;"),
    ).toEqual(["inner.html"]);
  });

  it("is not derailed by comments or regex literals containing quotes", () => {
    expect(
      extractStringLiterals(
        `// don't trip here\nconst m = /["']+/; if (x) return /it's/.test(y); load("real.txt");`,
      ),
    ).toEqual(["real.txt"]);
  });

  it("treats a slash after an operand as division, not a regex", () => {
    expect(
      extractStringLiterals(`const r = total / 2; load("after.txt");`),
    ).toEqual(["after.txt"]);
  });
});

describe("scanModuleLiterals: join/resolve composition", () => {
  const composites = (text: string) => scanModuleLiterals(text).composites;

  it("composes trailing literals after a nested-call base", () => {
    expect(
      composites(`p.join(getClientDir(), "returns", "label.hbs")`),
    ).toEqual(["returns/label.hbs"]);
  });

  it("keeps an argument list whole across parentheses in a quoted name", () => {
    expect(composites(`p.join(dir, "reports", "overview (EU).hbs")`)).toEqual([
      "reports/overview (EU).hbs",
    ]);
  });

  it("decodes escape sequences before composing", () => {
    expect(
      composites(`p.join(dir,"factur\\xe9s","r\\xe9sum\\xe9.hbs")`),
    ).toEqual(["facturés/résumé.hbs"]);
    expect(composites(`p.join(dir,"factur\\u00e9s","index.hbs")`)).toEqual([
      "facturés/index.hbs",
    ]);
  });

  it("ignores calls spelled in comments", () => {
    expect(
      composites(
        `// path.join(base, 'examples', 'orders.csv')\n/* resolve(a, "x", "y") */ run();`,
      ),
    ).toEqual([]);
  });

  it("splits the run at any argument that is not one string literal", () => {
    expect(composites(`p.join(a, "x", locale, "y", "z")`)).toEqual(["y/z"]);
    expect(composites(`p.join(a, "x" + v, "y")`)).toEqual([]);
    expect(composites(`p.join(a, \`x\${v}\`, "y")`)).toEqual([]);
    expect(composites(`p.join(a, /re/, "y")`)).toEqual([]);
    expect(composites(`p.join(a, "lone")`)).toEqual([]);
  });

  it("composes an inner join inside another call's argument list", () => {
    expect(
      composites(`p.resolve(root, p.join(sub, "mail", "en"), suffix)`),
    ).toEqual(["mail/en"]);
  });

  it("never treats a template expression's sequence as arguments", () => {
    expect(
      composites('p.join(a, `${f("x"), "evil", "twin"}`, "y", "z")'),
    ).toEqual(["y/z"]);
  });

  it("composes template literals without expressions like plain strings", () => {
    expect(composites("p.join(dir, `mail`, `receipt.hbs`)")).toEqual([
      "mail/receipt.hbs",
    ]);
  });

  it("does not open a call frame for a method or function named join being defined", () => {
    expect(
      composites(`const o = { join(a, b) { return "x"; } }; o.join("q", r);`),
    ).toEqual([]);
  });
});

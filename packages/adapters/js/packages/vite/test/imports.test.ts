import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findUnresolvedLocalImports } from "../src/imports.js";

let root: string;

function write(relativePath: string, content: string) {
  const absolute = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-imports-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function unresolvedSpecifiers(entrypoint: string): string[] {
  return findUnresolvedLocalImports(root, entrypoint).map(
    (entry) => entry.specifier,
  );
}

describe("findUnresolvedLocalImports", () => {
  it("resolves specifiers the way Node ESM does: URLs, exact files", () => {
    write("item.mjs", "export const item = 1;\n");
    write("parts/sales tax.mjs", "export const tax = 0.1;\n");
    write("parts/value.mjs", "export const value = 2;\n");
    write("parts/index.js", "export const parts = [];\n");
    write(
      "server.mjs",
      `import { item } from "./item.mjs?v=one";
import { tax } from "./parts/sales%20tax.mjs";
import { value } from "./parts/value";
import { parts } from "./parts";
export default [item, tax, value, parts];
`,
    );
    // A query string and a percent-escape both load natively. A missing
    // extension and a directory import both fail natively, even though
    // value.mjs and parts/index.js exist.
    expect(unresolvedSpecifiers("server.mjs")).toEqual([
      "./parts/value",
      "./parts",
    ]);
  });

  it("catches a missing renderer behind an existing wrapper", () => {
    write(
      "server.mjs",
      'import { render } from "./dist/renderer/entry-server.js";\nexport default render;\n',
    );
    expect(unresolvedSpecifiers("server.mjs")).toEqual([
      "./dist/renderer/entry-server.js",
    ]);
    write("dist/renderer/entry-server.js", "export const render = () => {};\n");
    expect(unresolvedSpecifiers("server.mjs")).toEqual([]);
  });

  it("follows the local graph and reports the importing file", () => {
    write("server.mjs", 'import "./lib/routes.mjs";\n');
    write("lib/routes.mjs", 'import "../missing.mjs";\n');
    expect(findUnresolvedLocalImports(root, "server.mjs")).toEqual([
      { specifier: "../missing.mjs", importer: "lib/routes.mjs" },
    ]);
  });

  it("skips a file it cannot parse and keeps walking the rest", () => {
    write("server.mjs", 'import "./broken.mjs";\nimport "./gone.mjs";\n');
    write("broken.mjs", "import { from\n");
    expect(unresolvedSpecifiers("server.mjs")).toEqual(["./gone.mjs"]);
  });

  it("stays forgiving for anything that is not a static local import", () => {
    write(
      "server.mjs",
      `import * as http from "node:http";
import express from "express";
const lazy = () => import("./maybe-built-later.mjs");
export default [http, express, lazy];
`,
    );
    expect(unresolvedSpecifiers("server.mjs")).toEqual([]);
  });
});

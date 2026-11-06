import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { verifyOutsideWorkspace } from "../src/verify-outside-workspace.js";

/**
 * A synthetic workspace: a root `node_modules` standing in for the install,
 * and a package whose `dist/index.js` is the artifact under test. The real
 * esbuild is not involved; a fake `esbuild` package with a version is enough to
 * exercise which copy the artifact reaches.
 */
describe("verifyOutsideWorkspace", () => {
  let root: string;
  let pkgDir: string;

  function install(
    name: string,
    version: string,
    body = "module.exports = {};",
    extra: Record<string, unknown> = {},
  ): void {
    const dir = path.join(root, "node_modules", ...name.split("/"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name, version, main: "index.js", ...extra }),
    );
    fs.writeFileSync(path.join(dir, "index.js"), body);
  }

  function artifact(
    dependencies: Record<string, string>,
    indexJs: string,
  ): void {
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@scope/adapter", type: "module", dependencies }),
    );
    fs.writeFileSync(path.join(pkgDir, "dist", "index.js"), indexJs);
  }

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "verify-outside-")),
    );
    pkgDir = path.join(root, "packages", "adapter");
    fs.mkdirSync(pkgDir, { recursive: true });
    const host = `${process.platform}-${process.arch}`;
    install("esbuild", "0.25.4", "module.exports = { build() {} };", {
      optionalDependencies: {
        [`@esbuild/${host}`]: "0.25.4",
        "@esbuild/some-other-platform": "0.25.4",
      },
    });
    install(`@esbuild/${host}`, "0.25.4");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const base = () => ({
    packageDir: pkgDir,
    artifactDir: "dist",
    searchRoots: [pkgDir, root],
    entry: "index.js",
  });

  it("loads the artifact beside its declared dependencies only", () => {
    install("declared-lib", "1.0.0", "module.exports = { ok: true };");
    artifact(
      { esbuild: "0.25.4", "declared-lib": "^1.0.0" },
      `import lib from "declared-lib"; import { build } from "esbuild";
       export default function adapter() { return [lib.ok, typeof build]; }`,
    );
    expect(() =>
      verifyOutsideWorkspace({ ...base(), expectDefault: "function" }),
    ).not.toThrow();
  });

  it("fails when the artifact imports a package it neither vendors nor declares", () => {
    // Present in the workspace install, so an in-place import would succeed.
    install("undeclared-lib", "1.0.0");
    artifact(
      { esbuild: "0.25.4" },
      `import "undeclared-lib"; export default function adapter() {}`,
    );
    expect(() =>
      verifyOutsideWorkspace({ ...base(), expectDefault: "function" }),
    ).toThrow(/undeclared-lib/);
  });

  it("does not let the artifact reach a dependency's own dependency (nested layout)", () => {
    // `transitive` is installed and would be hoisted next to `declared-lib` in a
    // flat install, so an in-place import would find it. A consumer's strictest
    // layout nests it under declared-lib/node_modules, out of the artifact's
    // reach; the artifact must declare what it imports.
    install("transitive", "1.0.0");
    install(
      "declared-lib",
      "1.0.0",
      "module.exports = require('transitive');",
      {
        dependencies: { transitive: "^1.0.0" },
      },
    );
    artifact(
      { esbuild: "0.25.4", "declared-lib": "^1.0.0" },
      `import "declared-lib"; import "transitive"; export default function adapter() {}`,
    );
    expect(() =>
      verifyOutsideWorkspace({ ...base(), expectDefault: "function" }),
    ).toThrow(/Cannot find package 'transitive'/);
  });

  it("fails when esbuild resolves to a version other than the declared one", () => {
    // The install holds 0.25.4 (beforeEach); the package declares 0.21.5, as
    // when vite's copy is the one the resolver would find in the workspace.
    artifact(
      { esbuild: "0.21.5" },
      `import "esbuild"; export default function adapter() {}`,
    );
    expect(() =>
      verifyOutsideWorkspace({ ...base(), expectDefault: "function" }),
    ).toThrow(/esbuild 0\.25\.4 resolved, package\.json declares 0\.21\.5/);
  });

  it("fails when a declared dependency is not installed", () => {
    artifact({ esbuild: "0.25.4", missing: "1.0.0" }, `export default 1;`);
    expect(() => verifyOutsideWorkspace(base())).toThrow(
      /"missing" is not installed/,
    );
  });

  it("checks the shape of the exports", () => {
    artifact(
      { esbuild: "0.25.4" },
      `export default { modifyConfig() {} }; export const name = "x"; export const fn = () => 1;`,
    );
    expect(() =>
      verifyOutsideWorkspace({
        ...base(),
        expectDefault: { methods: ["modifyConfig"] },
        expectStrings: ["name"],
        expectFunctions: ["fn"],
      }),
    ).not.toThrow();
    expect(() =>
      verifyOutsideWorkspace({
        ...base(),
        expectDefault: { methods: ["onBuildComplete"] },
      }),
    ).toThrow(/lacks method onBuildComplete/);
    expect(() =>
      verifyOutsideWorkspace({ ...base(), expectDefault: "function" }),
    ).toThrow(/default export is not a function/);
  });

  it("accepts a correct layout when the temp directory is a symlink", () => {
    // macOS: os.tmpdir() is /var/folders/…, and /var -> /private/var. Node
    // realpaths what it resolves, so the layout check must compare realpaths.
    const realTmp = fs.mkdtempSync(path.join(os.tmpdir(), "real-tmp-"));
    const linkTmp = path.join(root, "tmp-link");
    fs.symlinkSync(realTmp, linkTmp, "dir");
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = linkTmp;
    try {
      expect(os.tmpdir()).toBe(linkTmp);
      artifact(
        { esbuild: "0.25.4" },
        `import "esbuild"; export default function adapter() {}`,
      );
      expect(() =>
        verifyOutsideWorkspace({ ...base(), expectDefault: "function" }),
      ).not.toThrow();
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      fs.rmSync(realTmp, { recursive: true, force: true });
    }
  });

  it("loads further entries from the same layout", () => {
    install("only-second", "1.0.0");
    artifact(
      { esbuild: "0.25.4", "only-second": "^1.0.0" },
      `export default function adapter() {}`,
    );
    fs.writeFileSync(
      path.join(pkgDir, "dist", "second.js"),
      `import "only-second"; export const build = () => 1;`,
    );
    expect(() =>
      verifyOutsideWorkspace({
        ...base(),
        expectDefault: "function",
        entries: [{ entry: "second.js", expectFunctions: ["build"] }],
      }),
    ).not.toThrow();
    expect(() =>
      verifyOutsideWorkspace({
        ...base(),
        expectDefault: "function",
        entries: [{ entry: "second.js", expectFunctions: ["missing"] }],
      }),
    ).toThrow(/second\.js failed .* export missing is not a function/);
  });

  it("provides dependencies as hardlinks, not copies or symlinks", () => {
    install("declared-lib", "1.0.0");
    artifact(
      { esbuild: "0.25.4", "declared-lib": "^1.0.0" },
      `export default function adapter() {}`,
    );
    const sourceIno = fs.statSync(
      path.join(root, "node_modules", "declared-lib", "index.js"),
    ).ino;
    let linkedIno: number | undefined;
    let isSymlink: boolean | undefined;
    verifyOutsideWorkspace({
      ...base(),
      expectDefault: "function",
      also: (copy) => {
        const provided = path.join(
          copy,
          "..",
          "node_modules",
          "declared-lib",
          "index.js",
        );
        isSymlink = fs.lstatSync(provided).isSymbolicLink();
        linkedIno = fs.statSync(provided).ino;
      },
    });
    expect(isSymlink).toBe(false);
    expect(linkedIno).toBe(sourceIno);
  });

  it("runs further checks against the copy and cleans up afterwards", () => {
    artifact({ esbuild: "0.25.4" }, `export default function adapter() {}`);
    let seen: string | undefined;
    verifyOutsideWorkspace({
      ...base(),
      expectDefault: "function",
      also: (copy) => {
        seen = copy;
        expect(fs.existsSync(path.join(copy, "index.js"))).toBe(true);
        expect(
          fs.existsSync(path.join(copy, "..", "node_modules", "esbuild")),
        ).toBe(true);
      },
    });
    expect(seen).toBeDefined();
    expect(fs.existsSync(seen!)).toBe(false);
  });
});

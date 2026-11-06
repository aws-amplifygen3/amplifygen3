import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import {
  resolvePackage,
  readPackageJson,
  copyPackageWithDeps,
  isPlatformBinaryPackage,
} from "../src/dependency-resolver.js";

describe("dependency-resolver", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "dependency-resolver-test-")),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function createPackage(
    dir: string,
    name: string,
    deps: Record<string, string> = {},
    optionalDeps: Record<string, string> = {},
  ): string {
    const pkgDir = path.join(dir, "node_modules", ...name.split("/"));
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name,
        dependencies: deps,
        optionalDependencies: optionalDeps,
      }),
    );
    fs.writeFileSync(path.join(pkgDir, "index.js"), "module.exports = {};");
    return pkgDir;
  }

  describe("resolvePackage", () => {
    it("resolves package from first search root", () => {
      createPackage(tmpDir, "foo");
      const result = resolvePackage("foo", [tmpDir]);
      expect(result).toBe(path.join(tmpDir, "node_modules", "foo"));
    });

    it("resolves package from second search root if not in first", () => {
      const root1 = path.join(tmpDir, "root1");
      const root2 = path.join(tmpDir, "root2");
      fs.mkdirSync(root1, { recursive: true });
      createPackage(root2, "bar");
      const result = resolvePackage("bar", [root1, root2]);
      expect(result).toBe(path.join(root2, "node_modules", "bar"));
    });

    it("returns null for missing package", () => {
      expect(resolvePackage("nonexistent", [tmpDir])).toBeNull();
    });

    it("resolves scoped packages", () => {
      createPackage(tmpDir, "@scope/pkg");
      const result = resolvePackage("@scope/pkg", [tmpDir]);
      expect(result).toBe(path.join(tmpDir, "node_modules", "@scope", "pkg"));
    });
  });

  describe("readPackageJson", () => {
    it("reads and parses package.json", () => {
      const pkgDir = createPackage(tmpDir, "test-pkg", { dep1: "^1.0.0" });
      const result = readPackageJson(pkgDir);
      expect(result).not.toBeNull();
      expect(result!.dependencies).toEqual({ dep1: "^1.0.0" });
    });

    it("returns null for missing package.json", () => {
      expect(readPackageJson(path.join(tmpDir, "nonexistent"))).toBeNull();
    });
  });

  describe("copyPackageWithDeps", () => {
    it("keeps a test/ directory that a dependency's `files` publishes", () => {
      // lazystream publishes `test/*.js` and `test/*.md`. The development-dir
      // drop applies only to packages that declare no `files`.
      const pkgDir = createPackage(tmpDir, "lazy");
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "lazy",
          main: "lib/lazy.js",
          files: ["lib/lazy.js", "test/*.js"],
        }),
      );
      for (const rel of ["lib/lazy.js", "test/helper.js", "test/notes.txt"]) {
        const abs = path.join(pkgDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "");
      }

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["lazy"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const out = path.join(dest, "lazy");
      expect(fs.existsSync(path.join(out, "lib/lazy.js"))).toBe(true);
      expect(fs.existsSync(path.join(out, "test/helper.js"))).toBe(true);
      expect(fs.existsSync(path.join(out, "test/notes.txt"))).toBe(false);
    });

    it("does not create unrelated directories for a mid-path `**` glob", () => {
      // `a/**/b.js` must descend into a/ only; src/ and test/ hold nothing
      // published and must not appear even as empty directories.
      const pkgDir = createPackage(tmpDir, "midglob");
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "midglob", files: ["a/**/b.js"] }),
      );
      for (const rel of ["a/x/b.js", "a/x/c.js", "src/s.js", "test/t.js"]) {
        const abs = path.join(pkgDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "");
      }

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["midglob"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const out = path.join(dest, "midglob");
      expect(fs.readdirSync(out).sort()).toEqual(["a", "package.json"]);
      expect(fs.existsSync(path.join(out, "a/x/b.js"))).toBe(true);
      expect(fs.existsSync(path.join(out, "a/x/c.js"))).toBe(false);
    });

    it("skips excluded packages and does not follow their dependencies", () => {
      // host -> esbuild -> @esbuild/linux-x64 ; host -> plain
      createPackage(tmpDir, "host", { esbuild: "1", plain: "1" });
      createPackage(tmpDir, "esbuild", { "@esbuild/linux-x64": "1" });
      createPackage(tmpDir, "@esbuild/linux-x64");
      createPackage(tmpDir, "plain");

      const dest = path.join(tmpDir, "dest");
      const copied = copyPackageWithDeps(["host"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
        exclude: isPlatformBinaryPackage,
      });

      expect([...copied].sort()).toEqual(["host", "plain"]);
      expect(fs.existsSync(path.join(dest, "esbuild"))).toBe(false);
      expect(fs.existsSync(path.join(dest, "@esbuild"))).toBe(false);
    });

    it("drops an excluded package from a kept nested node_modules too", () => {
      // host carries its own nested esbuild (a different version than the
      // flat one). Nesting would normally keep it; exclusion applies at every
      // depth, so the consumer's install provides the only copy. That is why
      // adapters declare these packages at the exact version their hosts
      // resolve to: one copy must satisfy both.
      createPackage(tmpDir, "host", { esbuild: "2", plain: "1" });
      createPackage(tmpDir, "esbuild");
      createPackage(tmpDir, "plain");
      const nestedEsbuild = path.join(
        tmpDir,
        "node_modules",
        "host",
        "node_modules",
        "esbuild",
      );
      fs.mkdirSync(nestedEsbuild, { recursive: true });
      fs.writeFileSync(
        path.join(nestedEsbuild, "package.json"),
        JSON.stringify({ name: "esbuild", version: "2.0.0", main: "index.js" }),
      );
      fs.writeFileSync(path.join(nestedEsbuild, "index.js"), "");

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["host"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
        exclude: isPlatformBinaryPackage,
      });

      expect(
        fs.existsSync(path.join(dest, "host", "node_modules", "esbuild")),
      ).toBe(false);
      expect(fs.existsSync(path.join(dest, "esbuild"))).toBe(false);
      expect(fs.existsSync(path.join(dest, "plain"))).toBe(true);
    });

    it("honors glob patterns in a dependency's `files` (npm semantics)", () => {
      // Real shapes from vendored dependencies: `dist-*/**` (@aws-sdk clients),
      // `*.js` (root-only in npm, unlike .gitignore), `types/*.ts`.
      const pkgDir = createPackage(tmpDir, "globby");
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "globby",
          files: ["dist-*/**", "*.js", "types/*.ts", "./crc.js"],
        }),
      );
      for (const rel of [
        "dist-cjs/index.js",
        "dist-types/deep/a.d.ts",
        "root.js",
        "crc.js",
        "types/a.ts",
        "types/a.js",
        "lib/nested.js",
        "src/index.ts",
      ]) {
        const abs = path.join(pkgDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "");
      }

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["globby"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const out = path.join(dest, "globby");
      for (const rel of [
        "dist-cjs/index.js",
        "dist-types/deep/a.d.ts",
        "root.js",
        "crc.js",
        "types/a.ts",
        "package.json",
      ]) {
        expect(fs.existsSync(path.join(out, rel)), rel).toBe(true);
      }
      for (const rel of ["types/a.js", "lib", "src"]) {
        expect(fs.existsSync(path.join(out, rel)), rel).toBe(false);
      }
    });

    it("always ships `main` and `bin` targets even when `files` omits them", () => {
      // cross-spawn declares files: ["lib"] with main: index.js; npm pack still
      // includes index.js, so the vendored copy must too or require() fails.
      const pkgDir = createPackage(tmpDir, "spawny");
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "spawny",
          main: "index.js",
          bin: { spawny: "bin/cli.js" },
          files: ["lib"],
        }),
      );
      for (const rel of ["index.js", "lib/a.js", "bin/cli.js", "other.js"]) {
        const abs = path.join(pkgDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "");
      }

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["spawny"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const out = path.join(dest, "spawny");
      for (const rel of ["index.js", "lib/a.js", "bin/cli.js"]) {
        expect(fs.existsSync(path.join(out, rel)), rel).toBe(true);
      }
      expect(fs.existsSync(path.join(out, "other.js"))).toBe(false);
    });

    it("copies only a package's published files when it declares `files`", () => {
      // A workspace package resolved through its symlink carries its whole
      // source tree; only what `npm pack` would publish may be vendored.
      const pkgDir = createPackage(tmpDir, "@scope/own");
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@scope/own",
          files: ["dist/", "!**/*.test.*"],
        }),
      );
      for (const rel of [
        "dist/index.js",
        "dist/index.d.ts",
        "dist/index.js.map",
        "dist/index.test.js",
        "src/index.ts",
        "test/index.test.ts",
        "tsconfig.json",
        "README.md",
        "LICENSE",
        "node_modules/leftover/index.js",
      ]) {
        const abs = path.join(pkgDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "");
      }

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["@scope/own"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const out = path.join(dest, "@scope", "own");
      const shipped = [
        "package.json",
        "dist/index.js",
        "dist/index.d.ts",
        "README.md",
        "LICENSE",
      ];
      const dropped = [
        "dist/index.js.map",
        "dist/index.test.js",
        "src/index.ts",
        "test/index.test.ts",
        "tsconfig.json",
        "node_modules/leftover/index.js",
      ];
      for (const rel of shipped) {
        expect(fs.existsSync(path.join(out, rel)), rel).toBe(true);
      }
      for (const rel of dropped) {
        expect(fs.existsSync(path.join(out, rel)), rel).toBe(false);
      }
    });

    it("copies everything but development entries when `files` is absent", () => {
      const pkgDir = createPackage(tmpDir, "plain");
      for (const rel of [
        "lib/a.js",
        "lib/a.js.map",
        "test/a.test.js",
        "test/fixture.json",
        "coverage/lcov.info",
        "node_modules/x/index.js",
        "extra.json",
      ]) {
        const abs = path.join(pkgDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "");
      }

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["plain"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const out = path.join(dest, "plain");
      expect(fs.existsSync(path.join(out, "lib/a.js"))).toBe(true);
      expect(fs.existsSync(path.join(out, "extra.json"))).toBe(true);
      expect(fs.existsSync(path.join(out, "lib/a.js.map"))).toBe(false);
      expect(fs.existsSync(path.join(out, "test/a.test.js"))).toBe(false);
      expect(fs.existsSync(path.join(out, "test/fixture.json"))).toBe(false);
      expect(fs.existsSync(path.join(out, "coverage"))).toBe(false);
      expect(fs.existsSync(path.join(out, "node_modules"))).toBe(false);
    });

    it("still discovers deps declared only in a package's nested node_modules", () => {
      // The nested node_modules is scanned for dependency discovery even though
      // it is not copied.
      const pkgDir = createPackage(tmpDir, "host");
      const nestedDir = path.join(pkgDir, "node_modules", "nested-only");
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, "package.json"),
        JSON.stringify({ name: "nested-only", dependencies: { leaf: "1" } }),
      );
      createPackage(tmpDir, "leaf");

      const dest = path.join(tmpDir, "dest");
      const copied = copyPackageWithDeps(["host"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      expect(copied.has("leaf")).toBe(true);
      expect(fs.existsSync(path.join(dest, "host", "node_modules"))).toBe(
        false,
      );
    });

    it("keeps a nested dependency that pins a different version than the flat one", () => {
      // npm nests `minipass@7` under `path-scurry` when the root holds
      // `minipass@4`; dropping that nesting breaks path-scurry at runtime.
      const scurry = createPackage(tmpDir, "path-scurry", { minipass: "^7" });
      const flat = createPackage(tmpDir, "minipass");
      fs.writeFileSync(
        path.join(flat, "package.json"),
        JSON.stringify({ name: "minipass", version: "4.2.8" }),
      );
      const nestedDir = path.join(scurry, "node_modules", "minipass");
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, "package.json"),
        JSON.stringify({ name: "minipass", version: "7.1.3" }),
      );
      fs.writeFileSync(path.join(nestedDir, "index.js"), "");

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["path-scurry"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const nestedOut = path.join(
        dest,
        "path-scurry",
        "node_modules",
        "minipass",
        "package.json",
      );
      expect(fs.existsSync(nestedOut)).toBe(true);
      expect(JSON.parse(fs.readFileSync(nestedOut, "utf8")).version).toBe(
        "7.1.3",
      );
      const flatOut = path.join(dest, "minipass", "package.json");
      expect(JSON.parse(fs.readFileSync(flatOut, "utf8")).version).toBe(
        "4.2.8",
      );
    });

    it("keeps a nested scoped dependency that pins a different version (esbuild binaries)", () => {
      // @opennextjs/aws nests esbuild@0.25 and @esbuild/linux-x64@0.25 beside a
      // flat esbuild@0.21; both halves must travel together or esbuild fails
      // with "Host version does not match binary version".
      const host = createPackage(tmpDir, "host", { esbuild: "^0.25" });
      for (const [name, version, where] of [
        ["esbuild", "0.21.5", tmpDir],
        ["@esbuild/linux-x64", "0.21.5", tmpDir],
        ["esbuild", "0.25.4", host],
        ["@esbuild/linux-x64", "0.25.4", host],
      ] as const) {
        const dir = path.join(where, "node_modules", ...name.split("/"));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, "package.json"),
          JSON.stringify({ name, version }),
        );
      }

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["host"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const nested = (n: string) =>
        JSON.parse(
          fs.readFileSync(
            path.join(dest, "host", "node_modules", n, "package.json"),
            "utf8",
          ),
        ).version;
      expect(nested("esbuild")).toBe("0.25.4");
      expect(nested("@esbuild/linux-x64")).toBe("0.25.4");
    });

    it("drops development directories inside a kept nested dependency", () => {
      // host -> nested@2 beside flat nested@1; nested declares no `files`, so
      // its .github/ is dropped while its runtime stays.
      const host = createPackage(tmpDir, "host");
      fs.writeFileSync(
        path.join(host, "package.json"),
        JSON.stringify({ name: "host", dependencies: { nested: "2" } }),
      );
      const nestedDir = path.join(host, "node_modules", "nested");
      for (const rel of ["index.js", ".github/ci.yml", "test/x.js"]) {
        const abs = path.join(nestedDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "");
      }
      fs.writeFileSync(
        path.join(nestedDir, "package.json"),
        JSON.stringify({ name: "nested", version: "2.0.0" }),
      );
      const flat = createPackage(tmpDir, "nested");
      fs.writeFileSync(
        path.join(flat, "package.json"),
        JSON.stringify({ name: "nested", version: "1.0.0" }),
      );

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["host"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      const out = path.join(dest, "host", "node_modules", "nested");
      expect(fs.existsSync(path.join(out, "index.js"))).toBe(true);
      expect(fs.existsSync(path.join(out, ".github"))).toBe(false);
      expect(fs.existsSync(path.join(out, "test"))).toBe(false);
    });

    it("drops a nested dependency whose version matches the flat one", () => {
      const host = createPackage(tmpDir, "host", { leaf: "1" });
      const flat = createPackage(tmpDir, "leaf");
      fs.writeFileSync(
        path.join(flat, "package.json"),
        JSON.stringify({ name: "leaf", version: "1.0.0" }),
      );
      const nestedDir = path.join(host, "node_modules", "leaf");
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, "package.json"),
        JSON.stringify({ name: "leaf", version: "1.0.0" }),
      );

      const dest = path.join(tmpDir, "dest");
      copyPackageWithDeps(["host"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      expect(fs.existsSync(path.join(dest, "host", "node_modules"))).toBe(
        false,
      );
      expect(fs.existsSync(path.join(dest, "leaf", "package.json"))).toBe(true);
    });

    it("copies a package to destination", () => {
      createPackage(tmpDir, "simple-pkg");
      const dest = path.join(tmpDir, "output");
      fs.mkdirSync(dest, { recursive: true });

      const copied = copyPackageWithDeps(["simple-pkg"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      expect(copied.has("simple-pkg")).toBe(true);
      expect(fs.existsSync(path.join(dest, "simple-pkg", "index.js"))).toBe(
        true,
      );
    });

    it("copies transitive dependencies", () => {
      createPackage(tmpDir, "leaf");
      createPackage(tmpDir, "middle", { leaf: "*" });
      createPackage(tmpDir, "root-pkg", { middle: "*" });
      const dest = path.join(tmpDir, "output");
      fs.mkdirSync(dest, { recursive: true });

      const copied = copyPackageWithDeps(["root-pkg"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      expect(copied.has("root-pkg")).toBe(true);
      expect(copied.has("middle")).toBe(true);
      expect(copied.has("leaf")).toBe(true);
    });

    it("copies optional dependencies", () => {
      createPackage(tmpDir, "opt-dep");
      createPackage(tmpDir, "pkg-with-opt", {}, { "opt-dep": "*" });
      const dest = path.join(tmpDir, "output");
      fs.mkdirSync(dest, { recursive: true });

      const copied = copyPackageWithDeps(["pkg-with-opt"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      expect(copied.has("opt-dep")).toBe(true);
    });

    it("skips .bin directories", () => {
      createPackage(tmpDir, "has-bin");
      const binDir = path.join(
        tmpDir,
        "node_modules",
        "has-bin",
        "node_modules",
        ".bin",
      );
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, "cmd"), "#!/bin/sh");
      const dest = path.join(tmpDir, "output");
      fs.mkdirSync(dest, { recursive: true });

      copyPackageWithDeps(["has-bin"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      expect(
        fs.existsSync(path.join(dest, "has-bin", "node_modules", ".bin")),
      ).toBe(false);
    });

    it("does not copy same package twice", () => {
      createPackage(tmpDir, "shared");
      createPackage(tmpDir, "a", { shared: "*" });
      createPackage(tmpDir, "b", { shared: "*" });
      const dest = path.join(tmpDir, "output");
      fs.mkdirSync(dest, { recursive: true });

      const copied = copyPackageWithDeps(["a", "b"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      // shared should appear once in the set
      expect([...copied].filter((n) => n === "shared").length).toBe(1);
    });

    it("warns on unresolvable package", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const dest = path.join(tmpDir, "output");
      fs.mkdirSync(dest, { recursive: true });

      const copied = copyPackageWithDeps(["missing-pkg"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      expect(copied.has("missing-pkg")).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("missing-pkg"),
      );
      warnSpy.mockRestore();
    });

    it("scans nested node_modules for additional deps", () => {
      // Create a package with a nested dep that has its own dependency
      createPackage(tmpDir, "nested-dep-leaf");
      const parentPkg = createPackage(tmpDir, "parent-pkg");
      const nestedDir = path.join(parentPkg, "node_modules", "nested-child");
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, "package.json"),
        JSON.stringify({
          name: "nested-child",
          dependencies: { "nested-dep-leaf": "*" },
        }),
      );

      const dest = path.join(tmpDir, "output");
      fs.mkdirSync(dest, { recursive: true });

      const copied = copyPackageWithDeps(["parent-pkg"], {
        searchRoots: [tmpDir],
        destNodeModules: dest,
      });

      expect(copied.has("nested-dep-leaf")).toBe(true);
    });
  });
});

// --- Carried from the former copy-package-with-deps suite: the cases below are
// not covered above (symlink dereference, cycle termination, graph closure). ---

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bundle-tools-test-"));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Creates a fake package inside a node_modules directory.
 * Returns the path to the package directory.
 */
function createFakePackage(
  nodeModulesDir: string,
  name: string,
  deps: Record<string, string> = {},
  optionalDeps: Record<string, string> = {},
): string {
  const pkgDir = path.join(nodeModulesDir, name);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name,
      version: "1.0.0",
      dependencies: deps,
      optionalDependencies: optionalDeps,
    }),
  );
  fs.writeFileSync(
    path.join(pkgDir, "index.js"),
    `module.exports = "${name}";`,
  );
  return pkgDir;
}

describe("copyPackageWithDeps (symlinks and cycles)", () => {
  it("should dereference symlinks", () => {
    const tmpDir = createTmpDir();
    try {
      // Create the real package in a separate location
      const realPkgDir = path.join(tmpDir, "real-packages", "symlinked-pkg");
      fs.mkdirSync(realPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(realPkgDir, "package.json"),
        JSON.stringify({ name: "symlinked-pkg", version: "1.0.0" }),
      );
      fs.writeFileSync(
        path.join(realPkgDir, "index.js"),
        "module.exports = 'real';",
      );

      // Create a symlink in node_modules pointing to the real package
      const nm = path.join(tmpDir, "node_modules");
      fs.mkdirSync(nm, { recursive: true });
      fs.symlinkSync(realPkgDir, path.join(nm, "symlinked-pkg"));

      const destDir = path.join(tmpDir, "dest", "node_modules");
      fs.mkdirSync(destDir, { recursive: true });

      copyPackageWithDeps(["symlinked-pkg"], {
        searchRoots: [tmpDir],
        destNodeModules: destDir,
      });

      // The copied package should be a real directory, not a symlink
      const copiedPkgPath = path.join(destDir, "symlinked-pkg");
      expect(fs.existsSync(copiedPkgPath)).toBe(true);
      const stat = fs.lstatSync(copiedPkgPath);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isDirectory()).toBe(true);

      // Content should be present
      expect(
        fs.readFileSync(path.join(copiedPkgPath, "index.js"), "utf8"),
      ).toBe("module.exports = 'real';");
    } finally {
      cleanupDir(tmpDir);
    }
  });

  it("should handle circular dependencies without infinite loops", () => {
    const tmpDir = createTmpDir();
    try {
      const nm = path.join(tmpDir, "node_modules");
      // Package A depends on B, package B depends on A
      createFakePackage(nm, "circular-a", { "circular-b": "1.0.0" });
      createFakePackage(nm, "circular-b", { "circular-a": "1.0.0" });

      const destDir = path.join(tmpDir, "dest", "node_modules");
      fs.mkdirSync(destDir, { recursive: true });

      // This should terminate without infinite recursion
      const copied = copyPackageWithDeps(["circular-a"], {
        searchRoots: [tmpDir],
        destNodeModules: destDir,
      });

      // Both packages should be copied
      expect(copied.has("circular-a")).toBe(true);
      expect(copied.has("circular-b")).toBe(true);
      expect(
        fs.existsSync(path.join(destDir, "circular-a", "package.json")),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(destDir, "circular-b", "package.json")),
      ).toBe(true);
    } finally {
      cleanupDir(tmpDir);
    }
  });
});

const depGraphTestCases: Array<Map<string, string[]>> = [
  // Linear chain: A → B → C
  new Map([
    ["pkg-0", ["pkg-1"]],
    ["pkg-1", ["pkg-2"]],
    ["pkg-2", []],
  ]),
  // Diamond: A → B, A → C, B → D, C → D
  new Map([
    ["pkg-0", ["pkg-1", "pkg-2"]],
    ["pkg-1", ["pkg-3"]],
    ["pkg-2", ["pkg-3"]],
    ["pkg-3", []],
  ]),
  // Circular: A → B → A
  new Map([
    ["pkg-0", ["pkg-1"]],
    ["pkg-1", ["pkg-0"]],
  ]),
  // Circular triangle: A → B → C → A
  new Map([
    ["pkg-0", ["pkg-1"]],
    ["pkg-1", ["pkg-2"]],
    ["pkg-2", ["pkg-0"]],
  ]),
  // Star: A → B, A → C, A → D
  new Map([
    ["pkg-0", ["pkg-1", "pkg-2", "pkg-3"]],
    ["pkg-1", []],
    ["pkg-2", []],
    ["pkg-3", []],
  ]),
  // No deps: isolated packages
  new Map([
    ["pkg-0", []],
    ["pkg-1", []],
  ]),
  // Deep chain: A → B → C → D → E
  new Map([
    ["pkg-0", ["pkg-1"]],
    ["pkg-1", ["pkg-2"]],
    ["pkg-2", ["pkg-3"]],
    ["pkg-3", ["pkg-4"]],
    ["pkg-4", []],
  ]),
  // Complex: multiple paths and a cycle
  new Map([
    ["pkg-0", ["pkg-1", "pkg-2"]],
    ["pkg-1", ["pkg-3"]],
    ["pkg-2", ["pkg-3", "pkg-4"]],
    ["pkg-3", ["pkg-5"]],
    ["pkg-4", ["pkg-5"]],
    ["pkg-5", ["pkg-0"]], // cycle back to root
  ]),
  // Single package, no deps
  new Map([
    ["pkg-0", []],
    ["pkg-1", ["pkg-0"]],
  ]),
  // Wide: A depends on many
  new Map([
    ["pkg-0", ["pkg-1", "pkg-2", "pkg-3", "pkg-4", "pkg-5"]],
    ["pkg-1", []],
    ["pkg-2", []],
    ["pkg-3", []],
    ["pkg-4", []],
    ["pkg-5", []],
  ]),
];

describe("Dependency resolver transitivity", () => {
  /**
   *
   * For any package with a package.json declaring dependencies,
   * copyPackageWithDeps SHALL recursively resolve and copy all transitive
   * dependencies. For any package already visited, the resolver SHALL not
   * copy it again (no infinite loops on circular dependencies). The set of
   * copied packages SHALL be a superset of all reachable packages from the
   * initial set.
   */
  it("copied packages are a superset of all reachable transitive dependencies", () => {
    for (const graph of depGraphTestCases) {
      const tmpDir = createTmpDir();
      try {
        const nm = path.join(tmpDir, "node_modules");

        // Create all packages in the graph
        for (const [name, deps] of graph) {
          const depRecord: Record<string, string> = {};
          for (const dep of deps) {
            depRecord[dep] = "1.0.0";
          }
          createFakePackage(nm, name, depRecord);
        }

        const destDir = path.join(tmpDir, "dest", "node_modules");
        fs.mkdirSync(destDir, { recursive: true });

        // Start from the first package
        const startPkg = [...graph.keys()][0];
        const copied = copyPackageWithDeps([startPkg], {
          searchRoots: [tmpDir],
          destNodeModules: destDir,
        });

        // Compute expected reachable set via BFS
        const reachable = new Set<string>();
        const queue = [startPkg];
        while (queue.length > 0) {
          const current = queue.shift()!;
          if (reachable.has(current)) continue;
          reachable.add(current);
          const deps = graph.get(current) ?? [];
          for (const dep of deps) {
            if (!reachable.has(dep)) queue.push(dep);
          }
        }

        // copied must be a superset of reachable
        for (const pkg of reachable) {
          expect(copied.has(pkg)).toBe(true);
        }

        // Every copied package should exist on disk
        for (const pkg of copied) {
          expect(fs.existsSync(path.join(destDir, pkg, "package.json"))).toBe(
            true,
          );
        }
      } finally {
        cleanupDir(tmpDir);
      }
    }
  });
});

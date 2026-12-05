import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildSync } from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function readFileList(name: string): string[] {
  const source = fs.readFileSync(
    path.join(packageDir, "src", "scripts", "esbuild-bundle.ts"),
    "utf-8",
  );
  const match = source.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`));
  return Array.from(match![1].matchAll(/"([^"]+)"/g)).map((m) => m[1]);
}

const LAYOUTS = [
  {
    name: "native",
    sourceDir: path.join(packageDir, "src", "runtime"),
    destDir: path.join("bundle", "runtime"),
    files: readFileList("NATIVE_RUNTIME_FILES"),
  },
  {
    name: "OpenNext",
    sourceDir: path.join(packageDir, "src", "opennext", "runtime"),
    destDir: path.join("bundle", "opennext", "runtime"),
    files: readFileList("OPENNEXT_RUNTIME_FILES"),
  },
];

describe("packaged runtime templates", () => {
  let root: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-packaging-"));
    for (const layout of LAYOUTS) {
      fs.mkdirSync(path.join(root, layout.destDir), { recursive: true });
      for (const file of layout.files) {
        fs.copyFileSync(
          path.join(layout.sourceDir, file),
          path.join(root, layout.destDir, file),
        );
      }
    }
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe.each(LAYOUTS)("$name layout", (layout) => {
    it("copies every runtime file it lists", () => {
      for (const file of layout.files) {
        expect(fs.existsSync(path.join(layout.sourceDir, file))).toBe(true);
      }
    });

    it("has every relative import of a copied template beside it or in the native layout", () => {
      const unresolved: string[] = [];
      for (const file of layout.files.filter((f) => f.endsWith(".ts"))) {
        const source = fs.readFileSync(
          path.join(root, layout.destDir, file),
          "utf-8",
        );
        for (const match of source.matchAll(/from "(\.[^"]+)"/g)) {
          const target = path
            .resolve(path.join(root, layout.destDir), match[1])
            .replace(/\.js$/, ".ts");
          if (!fs.existsSync(target)) {
            unresolved.push(`${file} -> ${match[1]}`);
          }
        }
      }
      expect(unresolved).toEqual([]);
    });

    it("bundles the middleware adapter from the packaged layout", () => {
      const outfile = path.join(root, `${layout.name}-handler.mjs`);
      expect(() =>
        buildSync({
          entryPoints: [
            path.join(root, layout.destDir, "middleware-adapter.ts"),
          ],
          bundle: true,
          platform: "node",
          format: "esm",
          outfile,
          logLevel: "silent",
        }),
      ).not.toThrow();
      expect(fs.readFileSync(outfile, "utf-8")).toContain("withNextConfig");
    });
  });
});

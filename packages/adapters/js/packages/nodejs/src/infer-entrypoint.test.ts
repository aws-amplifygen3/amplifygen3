import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  PackageScopeError,
  inferServerEntrypoint,
  resolveEntrypointModuleSystem,
} from "./infer-entrypoint.js";

const CONVENTIONAL_ENTRYPOINTS = [
  "server.js",
  "server.mjs",
  "server.cjs",
] as const;

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "amplify-nodejs-inference-"));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function writePackageJson(content: unknown): void {
  const serialized =
    typeof content === "string" ? content : JSON.stringify(content, null, 2);
  writeFileSync(join(projectRoot, "package.json"), serialized, "utf8");
}

function writeProjectFile(relativePath: string): void {
  const segments = relativePath.split("/");
  segments.pop();

  if (segments.length > 0) {
    mkdirSync(join(projectRoot, ...segments), { recursive: true });
  }

  writeFileSync(join(projectRoot, relativePath), "export {};\n", "utf8");
}

function writeNestedPackageJson(
  directory: string,
  content: Record<string, unknown>,
): void {
  mkdirSync(join(projectRoot, directory), { recursive: true });
  writeFileSync(
    join(projectRoot, directory, "package.json"),
    JSON.stringify(content, null, 2),
    "utf8",
  );
}

describe("inferServerEntrypoint package.json main", () => {
  it("returns an existing main before considering conventional candidates", () => {
    writePackageJson({ main: "dist/app.js", type: "module" });
    writeProjectFile("dist/app.js");
    writeProjectFile("server.cjs");

    expect(inferServerEntrypoint(projectRoot)).toEqual({
      kind: "found",
      entrypoint: "dist/app.js",
      moduleSystem: "esm",
    });
  });

  it("returns none for a missing main without scanning alternatives", () => {
    writePackageJson({ main: "dist/missing.js" });
    writeProjectFile("server.js");

    expect(inferServerEntrypoint(projectRoot)).toEqual({ kind: "none" });
  });

  it("uses the main extension before package type", () => {
    writePackageJson({ main: "app.mjs", type: "commonjs" });
    writeProjectFile("app.mjs");

    expect(inferServerEntrypoint(projectRoot)).toEqual({
      kind: "found",
      entrypoint: "app.mjs",
      moduleSystem: "esm",
    });

    writePackageJson({ main: "app.cjs", type: "module" });
    writeProjectFile("app.cjs");

    expect(inferServerEntrypoint(projectRoot)).toEqual({
      kind: "found",
      entrypoint: "app.cjs",
      moduleSystem: "cjs",
    });
  });
});

describe("inferServerEntrypoint conventional root candidates", () => {
  it.each([
    ["server.js", undefined, "cjs"],
    ["server.js", "module", "esm"],
    ["server.mjs", "commonjs", "esm"],
    ["server.cjs", "module", "cjs"],
  ] as const)(
    "infers %s with package type %s as %s",
    (entrypoint, packageType, moduleSystem) => {
      writePackageJson(packageType === undefined ? {} : { type: packageType });
      writeProjectFile(entrypoint);

      expect(inferServerEntrypoint(projectRoot)).toEqual({
        kind: "found",
        entrypoint,
        moduleSystem,
      });
    },
  );

  it("returns sorted candidates when multiple conventional files exist", () => {
    writeProjectFile("server.mjs");
    writeProjectFile("server.js");
    writeProjectFile("server.cjs");

    expect(inferServerEntrypoint(projectRoot)).toEqual({
      kind: "ambiguous",
      candidates: ["server.cjs", "server.js", "server.mjs"],
    });
  });

  it("returns none when there are no conventional candidates", () => {
    writePackageJson({ name: "no-server" });

    expect(inferServerEntrypoint(projectRoot)).toEqual({ kind: "none" });
  });

  it("ignores a start script even when the script target exists", () => {
    writePackageJson({ scripts: { start: "node app.js" } });
    writeProjectFile("app.js");

    expect(inferServerEntrypoint(projectRoot)).toEqual({ kind: "none" });
  });

  it("does not inspect dependency names or recurse into src", () => {
    writePackageJson({
      dependencies: { express: "1.0.0", fastify: "1.0.0", hono: "1.0.0" },
    });
    writeProjectFile("src/server.js");

    expect(inferServerEntrypoint(projectRoot)).toEqual({ kind: "none" });
  });
});

describe("inferServerEntrypoint package.json failures", () => {
  it("scans root candidates when package.json is absent", () => {
    writeProjectFile("server.js");

    expect(inferServerEntrypoint(projectRoot)).toEqual({
      kind: "found",
      entrypoint: "server.js",
      moduleSystem: "cjs",
    });
  });

  it.each(["{not-json", "null", "[]"])(
    "scans root candidates when package.json is malformed: %s",
    (packageJson) => {
      writePackageJson(packageJson);
      writeProjectFile("server.mjs");

      expect(inferServerEntrypoint(projectRoot)).toEqual({
        kind: "found",
        entrypoint: "server.mjs",
        moduleSystem: "esm",
      });
    },
  );

  it.each(["{not-json", "null", "[]"])(
    "rejects a .js candidate whose module system depends on a malformed package.json: %s",
    (packageJson) => {
      writePackageJson(packageJson);
      writeProjectFile("server.js");

      expect(() => inferServerEntrypoint(projectRoot)).toThrow(
        PackageScopeError,
      );
    },
  );

  it("treats a non-string main as unusable and scans root candidates", () => {
    writePackageJson({ main: 42, type: "module" });
    writeProjectFile("server.js");

    expect(inferServerEntrypoint(projectRoot)).toEqual({
      kind: "found",
      entrypoint: "server.js",
      moduleSystem: "esm",
    });
  });
});

describe("inferServerEntrypoint candidate-set property", () => {
  it("returns none, found, or sorted ambiguous solely from root candidates", () => {
    fc.assert(
      fc.property(
        fc.subarray([...CONVENTIONAL_ENTRYPOINTS]),
        fc.boolean(),
        (candidates, isModule) => {
          const root = mkdtempSync(join(tmpdir(), "amplify-nodejs-property-"));

          try {
            writeFileSync(
              join(root, "package.json"),
              JSON.stringify({ type: isModule ? "module" : "commonjs" }),
              "utf8",
            );
            for (const candidate of candidates) {
              writeFileSync(join(root, candidate), "export {};\n", "utf8");
            }

            const result = inferServerEntrypoint(root);
            if (candidates.length === 0) {
              expect(result).toEqual({ kind: "none" });
            } else if (candidates.length > 1) {
              expect(result).toEqual({
                kind: "ambiguous",
                candidates: [...candidates].sort(),
              });
            } else {
              const entrypoint = candidates[0];
              const moduleSystem = entrypoint.endsWith(".mjs")
                ? "esm"
                : entrypoint.endsWith(".cjs")
                  ? "cjs"
                  : isModule
                    ? "esm"
                    : "cjs";
              expect(result).toEqual({
                kind: "found",
                entrypoint,
                moduleSystem,
              });
            }
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("resolveEntrypointModuleSystem", () => {
  it("treats an .mjs entrypoint as ESM even when the project is CommonJS", () => {
    writePackageJson({ name: "app" });

    expect(resolveEntrypointModuleSystem(projectRoot, "svc/main.mjs")).toBe(
      "esm",
    );
  });

  it("treats a .cjs entrypoint as CommonJS even when the project is ESM", () => {
    writePackageJson({ name: "app", type: "module" });

    expect(resolveEntrypointModuleSystem(projectRoot, "svc/main.cjs")).toBe(
      "cjs",
    );
  });

  it("resolves a .js entrypoint from the project type", () => {
    writePackageJson({ name: "app", type: "module" });

    expect(resolveEntrypointModuleSystem(projectRoot, "svc/main.js")).toBe(
      "esm",
    );
  });

  it("defaults a .js entrypoint to CommonJS when no type is declared", () => {
    writePackageJson({ name: "app" });

    expect(resolveEntrypointModuleSystem(projectRoot, "svc/main.js")).toBe(
      "cjs",
    );
  });

  it("resolves a .js entrypoint from its own nested package scope", () => {
    writePackageJson({ name: "app" });
    writeNestedPackageJson("sub", { name: "sub", type: "module" });

    expect(resolveEntrypointModuleSystem(projectRoot, "sub/server.js")).toBe(
      "esm",
    );
  });

  it("stops at the nearest manifest even when it declares no type", () => {
    writePackageJson({ name: "app", type: "module" });
    writeNestedPackageJson("sub", { name: "sub" });

    expect(resolveEntrypointModuleSystem(projectRoot, "sub/server.js")).toBe(
      "cjs",
    );
  });

  it("walks past intermediate directories that hold no manifest", () => {
    writePackageJson({ name: "app" });
    writeNestedPackageJson("packages/api", { name: "api", type: "module" });

    expect(
      resolveEntrypointModuleSystem(projectRoot, "packages/api/src/server.js"),
    ).toBe("esm");
  });

  it("keeps extension precedence over any nested scope", () => {
    writePackageJson({ name: "app" });
    writeNestedPackageJson("sub", { name: "sub", type: "module" });

    expect(resolveEntrypointModuleSystem(projectRoot, "sub/server.cjs")).toBe(
      "cjs",
    );
    expect(resolveEntrypointModuleSystem(projectRoot, "sub/server.mjs")).toBe(
      "esm",
    );
  });

  it("rejects a malformed nested manifest instead of adopting the root scope", () => {
    writePackageJson({ name: "app", type: "module" });
    mkdirSync(join(projectRoot, "sub"), { recursive: true });
    writeFileSync(
      join(projectRoot, "sub", "package.json"),
      "{ not json",
      "utf8",
    );

    expect(() =>
      resolveEntrypointModuleSystem(projectRoot, "sub/server.js"),
    ).toThrow(PackageScopeError);
  });

  it("defaults to CommonJS when package.json is absent", () => {
    expect(resolveEntrypointModuleSystem(projectRoot, "svc/main.js")).toBe(
      "cjs",
    );
  });

  it("rejects an unreadable package.json rather than defaulting", () => {
    writePackageJson("{ not json");

    expect(() =>
      resolveEntrypointModuleSystem(projectRoot, "svc/main.js"),
    ).toThrow(PackageScopeError);
  });

  it.each([".mjs", ".cjs"])(
    "still resolves a %s entrypoint past a malformed package.json",
    (extension) => {
      writePackageJson("{ not json");

      expect(
        resolveEntrypointModuleSystem(projectRoot, `svc/main${extension}`),
      ).toBe(extension === ".mjs" ? "esm" : "cjs");
    },
  );

  it("does not require the entrypoint to exist on disk", () => {
    writePackageJson({ name: "app", type: "module" });

    expect(resolveEntrypointModuleSystem(projectRoot, "never/written.js")).toBe(
      "esm",
    );
  });
});

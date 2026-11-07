import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { ComputeGenerator } from "../src/adapter/compute_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";

/**
 * The server's node_modules are assembled from a file trace of the server
 * output, not from each imported package's declared dependency tree. The
 * declared tree of a framework is its build toolchain: for a two-page Astro 7
 * app it came to 190 MB (vite, rolldown, shiki, esbuild) and failed the
 * compute size limit on hosts with more platform binaries installed. The one
 * textual hit for `astro` was an import quoted inside a JSDoc comment.
 */

function buildOutput(): AstroBuildOutput {
  return {
    buildMode: "server",
    staticOutput: false,
    pages: {},
    ssrRoutes: {
      "/": { path: "/", isDynamic: false, entrypoint: "entry.mjs" },
    },
    staticAssets: [],
    clientScripts: [],
    astroVersion: "7.4.4",
    trailingSlash: "ignore",
    basePath: "",
  } as AstroBuildOutput;
}

async function writePackage(
  dir: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = { "index.js": "module.exports = {};\n" },
): Promise<void> {
  await fs.outputJson(path.join(dir, "package.json"), {
    version: "1.0.0",
    main: "index.js",
    ...manifest,
  });
  for (const [rel, content] of Object.entries(files)) {
    await fs.outputFile(path.join(dir, rel), content);
  }
}

let appRoot: string;
let bundled: string;

beforeAll(async () => {
  appRoot = await fs.mkdtemp(path.join(os.tmpdir(), "astro-dep-trace-"));
  const nm = path.join(appRoot, "node_modules");

  await fs.outputJson(path.join(appRoot, "package.json"), {
    name: "app",
    private: true,
    type: "module",
    // As a customer app's manifest has them: the framework, this adapter, and
    // a runtime dependency.
    dependencies: {
      astro: "^7.0.0",
      "@aws-amplifygen3/adapter-astro": "0.1.6",
      "@astrojs/some-integration": "1.0.0",
      "client-only-lib": "1.0.0",
      "driver-by-name": "1.0.0",
    },
  });

  await fs.outputFile(
    path.join(appRoot, "dist", "server", "entry.mjs"),
    [
      "/**",
      " * Error text that quotes an import, as Astro's own does:",
      ' *   import { defineConfig } from "astro/config";',
      " */",
      'import cookie from "cookie";',
      'import { load } from "native-lib";',
      'import "host-lib";',
      "// A driver loaded by a name the trace cannot follow.",
      "const name = process.env.DRIVER ?? 'driver-by-name';",
      "export const driver = await import(name);",
      "export const handler = () => new Response(String(cookie) + String(load));",
      "",
    ].join("\n"),
  );

  // cookie: reached by the trace; declares a dependency the trace does not reach.
  await writePackage(path.join(nm, "cookie"), {
    name: "cookie",
    dependencies: { "cookie-unused-dep": "1.0.0" },
  });
  await writePackage(path.join(nm, "cookie-unused-dep"), {
    name: "cookie-unused-dep",
  });

  // host-lib carries its own nested copy of nested-native (2.0.0), which is
  // the copy the trace reaches; the hoisted nested-native is 1.0.0 and nothing
  // imports it. Manifest and binaries must come from the reached copy.
  await writePackage(
    path.join(nm, "host-lib"),
    { name: "host-lib" },
    { "index.js": 'require("nested-native");' },
  );
  await writePackage(
    path.join(nm, "host-lib", "node_modules", "nested-native"),
    { name: "nested-native", version: "2.0.0" },
    { "index.js": "module.exports = 2;", "bin/n-2.0.0.wasm": "\0asm" },
  );
  await writePackage(
    path.join(nm, "nested-native"),
    { name: "nested-native", version: "1.0.0" },
    { "index.js": "module.exports = 1;", "bin/n-1.0.0.wasm": "\0asm" },
  );

  // native-lib: reached; loads a .wasm by a computed path the trace cannot see.
  await writePackage(
    path.join(nm, "native-lib"),
    { name: "native-lib" },
    {
      "index.js": [
        'const v = require("./package.json").version;',
        'exports.load = () => require("fs").readFileSync(__dirname + "/lib/native-" + v + ".wasm");',
        "",
      ].join("\n"),
      "lib/native-1.0.0.wasm": "\0asm",
      "lib/README.md": "not an asset",
    },
  );

  // astro: the framework; its declared tree is the toolchain. Never copied.
  await writePackage(path.join(nm, "astro"), {
    name: "astro",
    dependencies: { "build-tool": "1.0.0" },
  });
  await writePackage(path.join(nm, "build-tool"), { name: "build-tool" });

  // A server chunk the trace cannot parse. It is still scanned textually.
  await fs.outputFile(
    path.join(appRoot, "dist", "server", "chunks", "unparsed.mjs"),
    "export { x } from 'named-in-unparsed-chunk';\nconst = ;\n",
  );

  // An integration and a client-only library: declared by the app, never
  // named by the server output. Not copied, nor their declared trees.
  await writePackage(path.join(nm, "@astrojs", "some-integration"), {
    name: "@astrojs/some-integration",
    dependencies: { "build-tool": "1.0.0" },
  });
  await writePackage(path.join(nm, "client-only-lib"), {
    name: "client-only-lib",
  });
  // Named by the server output in a chunk the trace cannot parse. Not declared
  // by the app (a transitive dependency of the framework, as most server
  // imports are): copied with its declared tree (the fallback).
  await writePackage(path.join(nm, "named-in-unparsed-chunk"), {
    name: "named-in-unparsed-chunk",
    dependencies: { "fallback-dep": "1.0.0" },
  });
  await writePackage(path.join(nm, "fallback-dep"), { name: "fallback-dep" });

  // driver-by-name: loaded by a computed name the server never spells out.
  // Neither the trace nor the textual scan can see it, so it is not copied,
  // as before this change; an app imports such a driver by its name.
  await writePackage(path.join(nm, "driver-by-name"), {
    name: "driver-by-name",
    dependencies: { "driver-dep": "1.0.0" },
  });
  await writePackage(path.join(nm, "driver-dep"), { name: "driver-dep" });

  // Not declared by the app, not reached: a textual hit alone copies nothing.
  await fs.appendFile(
    path.join(appRoot, "dist", "server", "entry.mjs"),
    '// see also: import x from "mentioned-only";\n',
  );
  await writePackage(path.join(nm, "mentioned-only"), {
    name: "mentioned-only",
  });

  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const outputDir = path.join(appRoot, ".amplify");
  await new ComputeGenerator(appRoot, outputDir, "default").generateCompute(
    buildOutput(),
  );
  bundled = path.join(outputDir, "compute", "default", "node_modules");
});

afterAll(async () => {
  vi.restoreAllMocks();
  await fs.remove(appRoot);
});

describe("server dependencies are assembled from a file trace", () => {
  it("copies a reached package's traced files and manifest", async () => {
    expect(await fs.pathExists(path.join(bundled, "cookie", "index.js"))).toBe(
      true,
    );
    expect(
      await fs.pathExists(path.join(bundled, "cookie", "package.json")),
    ).toBe(true);
  });

  it("does not copy a reached package's declared dependencies the trace did not reach", async () => {
    expect(await fs.pathExists(path.join(bundled, "cookie-unused-dep"))).toBe(
      false,
    );
  });

  it("never copies the framework or the adapter, even when the app declares them", async () => {
    expect(await fs.pathExists(path.join(bundled, "astro"))).toBe(false);
    expect(await fs.pathExists(path.join(bundled, "build-tool"))).toBe(false);
    expect(await fs.pathExists(path.join(bundled, "@aws-amplifygen3"))).toBe(
      false,
    );
  });

  it("ignores an import that appears only inside a comment", async () => {
    expect(await fs.pathExists(path.join(bundled, "mentioned-only"))).toBe(
      false,
    );
  });

  it("includes a reached package's native and wasm files loaded by a computed path", async () => {
    expect(
      await fs.pathExists(
        path.join(bundled, "native-lib", "lib", "native-1.0.0.wasm"),
      ),
    ).toBe(true);
    expect(
      await fs.pathExists(path.join(bundled, "native-lib", "lib", "README.md")),
    ).toBe(false);
  });

  it("takes the manifest and binaries from the copy the trace reached, not the hoisted one", async () => {
    const dir = path.join(bundled, "nested-native");
    expect((await fs.readJSON(path.join(dir, "package.json"))).version).toBe(
      "2.0.0",
    );
    expect(await fs.pathExists(path.join(dir, "bin", "n-2.0.0.wasm"))).toBe(
      true,
    );
    expect(await fs.pathExists(path.join(dir, "bin", "n-1.0.0.wasm"))).toBe(
      false,
    );
  });

  it("falls back to the declared tree for a package the server names but the trace cannot parse, declared or not", async () => {
    expect(
      await fs.pathExists(
        path.join(bundled, "named-in-unparsed-chunk", "package.json"),
      ),
    ).toBe(true);
    expect(await fs.pathExists(path.join(bundled, "fallback-dep"))).toBe(true);
  });

  it("does not copy an app dependency the server output never names", async () => {
    // An integration or a client-only library: the fallback's declared-tree
    // copy would bring the build toolchain back through the integration.
    expect(await fs.pathExists(path.join(bundled, "@astrojs"))).toBe(false);
    expect(await fs.pathExists(path.join(bundled, "client-only-lib"))).toBe(
      false,
    );
    expect(await fs.pathExists(path.join(bundled, "driver-by-name"))).toBe(
      false,
    );
    expect(await fs.pathExists(path.join(bundled, "driver-dep"))).toBe(false);
  });
});

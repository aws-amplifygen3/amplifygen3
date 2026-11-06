import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { generateCompute } from "../src/compute-generator.js";
import type { BuildContext } from "../src/types.js";

vi.mock("@aws-amplifygen3/nodejs-server-runtime/builder", () => ({
  bundleProxyEntrypoint: vi.fn(async ({ outfile }: { outfile: string }) => {
    fs.mkdirSync(path.dirname(outfile), { recursive: true });
    fs.writeFileSync(outfile, "// mocked proxy entrypoint\n");
  }),
}));

/**
 * Turbopack emits `.next/node_modules/<pkg>-<hash>` directory symlinks for
 * serverExternalPackages, and the SSR chunks resolve them via
 * `externalRequire("<pkg>-<hash>")`. The Amplify compute packaging walks with
 * `readdir({ withFileTypes: true })` and keeps only regular files and
 * directories, so a recreated symlink is DROPPED and the route 500s with
 * `Failed to load external module <pkg>-<hash>`. The adapter therefore
 * materializes each external as a REAL re-export shim (package.json + index.js
 * re-requiring the package by name) — plain files the walker keeps.
 *
 * Hashes and link shapes below are from a real next@16.3.0 build.
 */
describe("generateCompute (Turbopack hashed external shims)", () => {
  let tempDir: string;
  let projectDir: string;
  let distDir: string;
  let amplifyDir: string;
  let computeDir: string;
  let computeAppDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "compute-gen-hashed-ext-"),
    );
    projectDir = path.join(tempDir, "project");
    distDir = path.join(projectDir, ".next");
    amplifyDir = path.join(projectDir, ".amplify");
    computeDir = path.join(amplifyDir, "compute", "default");
    computeAppDir = path.join(computeDir, "project");
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.mkdir(amplifyDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  function makeCtx(): BuildContext {
    return {
      routing: {
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc: {
          header: "RSC",
          varyHeader: "RSC",
          contentTypeHeader: "text/x-component",
          prefetchHeader: "Next-Router-Prefetch",
          suffixes: {
            static: ".rsc",
            dynamic: ".rsc",
            prefetch: ".prefetch.rsc",
          },
        },
      },
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
        middleware: undefined,
      },
      projectDir,
      repoRoot: tempDir,
      distDir,
      config: {},
      nextVersion: "16.3.0",
      buildId: "test-build",
    };
  }

  /**
   * Asserts the entry is a REAL re-export shim (not a symlink): a directory
   * whose package.json points main at index.js, and whose index.js re-requires
   * `pkgName` — a plain-file form that survives the deploy packaging's
   * symlink-stripping file-walker.
   */
  async function expectReexportShim(
    dir: string,
    pkgName: string,
  ): Promise<void> {
    const st = await fsp.lstat(dir);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.isDirectory()).toBe(true);
    const manifest = JSON.parse(
      await fsp.readFile(path.join(dir, "package.json"), "utf-8"),
    );
    expect(manifest.main).toBe("index.js");
    expect(manifest.exports).toEqual({
      import: "./index.mjs",
      require: "./index.js",
    });
    // name is the shim's own hashed specifier (scope preserved), derived from
    // its path after `.next/node_modules/`.
    const marker = `${path.sep}node_modules${path.sep}`;
    const expectedName = dir
      .slice(dir.lastIndexOf(marker) + marker.length)
      .split(path.sep)
      .join("/");
    expect(manifest.name).toBe(expectedName);
    expect(await fsp.readFile(path.join(dir, "index.js"), "utf-8")).toBe(
      `module.exports = require(${JSON.stringify(pkgName)});\n`,
    );
  }

  /** Creates a real package plus the hashed dist symlink Turbopack emits. */
  async function seedExternalPackage(
    pkgName: string,
    hashedName: string,
  ): Promise<void> {
    const pkgDir = path.join(projectDir, "node_modules", pkgName);
    await fsp.mkdir(pkgDir, { recursive: true });
    await fsp.writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: pkgName, main: "index.js" }),
    );
    await fsp.writeFile(
      path.join(pkgDir, "index.js"),
      "module.exports = { ok: true };\n",
    );

    const linkPath = path.join(distDir, "node_modules", hashedName);
    await fsp.mkdir(path.dirname(linkPath), { recursive: true });
    const linkTarget = path.relative(path.dirname(linkPath), pkgDir);
    await fsp.symlink(linkTarget, linkPath);
  }

  /**
   * Like {@link seedExternalPackage}, but the dist symlink target is
   * WORKSPACE-ROOT-relative: it climbs to repoRoot (tempDir) and back into the
   * package, exactly as Turbopack emits when `outputFileTracingRoot` is a parent
   * of the app (the inferred-workspace-root case). The shim resolves the package
   * by name regardless of the link's target form.
   */
  async function seedWorkspaceRootRelativeExternal(
    pkgName: string,
    hashedName: string,
  ): Promise<void> {
    const pkgDir = path.join(projectDir, "node_modules", pkgName);
    await fsp.mkdir(pkgDir, { recursive: true });
    await fsp.writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: pkgName, main: "index.js" }),
    );
    await fsp.writeFile(
      path.join(pkgDir, "index.js"),
      "module.exports = { ok: true };\n",
    );

    const linkPath = path.join(distDir, "node_modules", hashedName);
    await fsp.mkdir(path.dirname(linkPath), { recursive: true });
    // Route the target through repoRoot (tempDir) and back into the package,
    // built by concatenation because path.relative() would minimize it.
    const upToRoot = path.relative(path.dirname(linkPath), tempDir);
    const viaRoot = path.join(upToRoot, path.relative(tempDir, pkgDir));
    if (!viaRoot.includes(`..${path.sep}..${path.sep}..`)) {
      throw new Error(`fixture not workspace-root-relative: ${viaRoot}`);
    }
    await fsp.symlink(viaRoot, linkPath);
  }

  it("writes a re-export shim so the external specifier resolves", async () => {
    await seedExternalPackage("bcryptjs", "bcryptjs-ee66c2bdc904f2cf");

    await generateCompute(makeCtx(), amplifyDir, "default");

    await expectReexportShim(
      path.join(
        computeAppDir,
        ".next",
        "node_modules",
        "bcryptjs-ee66c2bdc904f2cf",
      ),
      "bcryptjs",
    );
  });

  it("shims by package name regardless of the link's target form", async () => {
    // The Turbopack inferred-workspace-root case emits a target that climbs to
    // the tracing root and back into the package — text that escapes the
    // flattened Lambda task root if recreated as a symlink. The shim sidesteps
    // link text entirely: it re-requires the package by name.
    await seedWorkspaceRootRelativeExternal(
      "bcryptjs",
      "bcryptjs-ee66c2bdc904f2cf",
    );

    await generateCompute(makeCtx(), amplifyDir, "default");

    await expectReexportShim(
      path.join(
        computeAppDir,
        ".next",
        "node_modules",
        "bcryptjs-ee66c2bdc904f2cf",
      ),
      "bcryptjs",
    );
  });

  it("shims a pnpm/nested external by its package name (last node_modules segment)", async () => {
    // The link resolves through a pnpm store path
    // (`.pnpm/<pkg>@<ver>/node_modules/<pkg>`); the shim must require the bare
    // package name Node resolves — the segment after the LAST node_modules — not
    // the store sub-path.
    const storePkg = path.join(
      projectDir,
      "node_modules",
      ".pnpm",
      "bcryptjs@2.4.3",
      "node_modules",
      "bcryptjs",
    );
    await fsp.mkdir(storePkg, { recursive: true });
    await fsp.writeFile(
      path.join(storePkg, "package.json"),
      JSON.stringify({ name: "bcryptjs", main: "index.js" }),
    );
    await fsp.writeFile(
      path.join(storePkg, "index.js"),
      "module.exports = { ok: true };\n",
    );
    const topLink = path.join(projectDir, "node_modules", "bcryptjs");
    await fsp.symlink(path.relative(path.dirname(topLink), storePkg), topLink);
    const linkPath = path.join(
      distDir,
      "node_modules",
      "bcryptjs-ee66c2bdc904f2cf",
    );
    await fsp.mkdir(path.dirname(linkPath), { recursive: true });
    await fsp.symlink(path.relative(path.dirname(linkPath), topLink), linkPath);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await generateCompute(makeCtx(), amplifyDir, "default");
    const warnings = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();

    await expectReexportShim(
      path.join(
        computeAppDir,
        ".next",
        "node_modules",
        "bcryptjs-ee66c2bdc904f2cf",
      ),
      "bcryptjs",
    );
    // A nested/pnpm layout must warn loudly — a by-name require can't survive a
    // symlink-stripping packager for pnpm, so the limitation is never silent.
    expect(
      warnings.some((m) => m.includes("nested/pnpm node_modules store")),
    ).toBe(true);
  });

  it("shims scoped-package externals with the scoped specifier", async () => {
    await seedExternalPackage(
      path.join("@aws-sdk", "client-s3"),
      path.join("@aws-sdk", "client-s3-ecbef8e33fd0b8f0"),
    );

    await generateCompute(makeCtx(), amplifyDir, "default");

    await expectReexportShim(
      path.join(
        computeAppDir,
        ".next",
        "node_modules",
        "@aws-sdk",
        "client-s3-ecbef8e33fd0b8f0",
      ),
      "@aws-sdk/client-s3",
    );
  });

  it("does not inline the package into the bundle", async () => {
    // Inlining whole packages is what the symlink existed to prevent; the shim
    // must stay tiny — package.json + index.js only, never a copy of the
    // package's files.
    await seedExternalPackage("bcryptjs", "bcryptjs-ee66c2bdc904f2cf");
    const pkgDir = path.join(projectDir, "node_modules", "bcryptjs");
    await fsp.writeFile(path.join(pkgDir, "huge.bin"), "x".repeat(1024));

    await generateCompute(makeCtx(), amplifyDir, "default");

    const shimDir = path.join(
      computeAppDir,
      ".next",
      "node_modules",
      "bcryptjs-ee66c2bdc904f2cf",
    );
    const entries = (await fsp.readdir(shimDir)).sort();
    expect(entries).toEqual(["index.js", "index.mjs", "package.json"]);
    expect(fs.existsSync(path.join(shimDir, "huge.bin"))).toBe(false);
  });

  it("skips a broken hashed link instead of failing the build", async () => {
    const linkPath = path.join(
      distDir,
      "node_modules",
      "gone-deadbeefdeadbeef",
    );
    await fsp.mkdir(path.dirname(linkPath), { recursive: true });
    await fsp.symlink("../../node_modules/does-not-exist", linkPath);

    await expect(
      generateCompute(makeCtx(), amplifyDir, "default"),
    ).resolves.not.toThrow();

    const copied = path.join(
      computeAppDir,
      ".next",
      "node_modules",
      "gone-deadbeefdeadbeef",
    );
    expect(fs.existsSync(copied)).toBe(false);
  });

  it("refuses a hashed link whose target escapes the repo root", async () => {
    const outside = path.join(
      tempDir,
      "..",
      `escape-${path.basename(tempDir)}`,
    );
    await fsp.mkdir(outside, { recursive: true });
    try {
      const linkPath = path.join(
        distDir,
        "node_modules",
        "escapee-0123456789abcdef",
      );
      await fsp.mkdir(path.dirname(linkPath), { recursive: true });
      await fsp.symlink(outside, linkPath);

      await expect(
        generateCompute(makeCtx(), amplifyDir, "default"),
      ).rejects.toThrow(/resolves outside the repo/);
    } finally {
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });
  it("exposes named exports to an ESM importer as well as to require()", async () => {
    // Turbopack loads an external through import() when the importer is ESM
    // (the DSQL connector importing `{ Pool } from "pg"`). A CJS-only shim gave
    // that importer only `default`, so `Pool` was undefined at runtime.
    await seedExternalPackage("pg", "pg-ee66c2bdc904f2cf");
    const pkgDir = path.join(projectDir, "node_modules", "pg");
    await fsp.writeFile(
      path.join(pkgDir, "index.js"),
      "class Pool {}\nmodule.exports = { Pool, ok: true };\n",
    );

    await generateCompute(makeCtx(), amplifyDir, "default");

    // Resolution by name needs <app>/node_modules/pg next to the shim.
    const appNm = path.join(computeAppDir, "node_modules", "pg");
    await fsp.mkdir(path.dirname(appNm), { recursive: true });
    await fsp.cp(pkgDir, appNm, { recursive: true });

    const shimDir = path.join(
      computeAppDir,
      ".next",
      "node_modules",
      "pg-ee66c2bdc904f2cf",
    );
    const { createRequire } = await import("node:module");
    const req = createRequire(path.join(shimDir, "package.json"));
    expect(typeof req(shimDir).Pool).toBe("function");

    const esm = await import(
      path.join(shimDir, "index.mjs").replace(/\\/g, "/")
    );
    expect(typeof esm.Pool).toBe("function");
    expect(typeof esm.default.Pool).toBe("function");
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateCompute } from "../src/compute-generator.js";
import type { BuildContext } from "../src/types.js";

vi.mock("@aws-amplifygen3/nodejs-server-runtime/builder", () => ({
  bundleProxyEntrypoint: vi.fn(async ({ outfile }: { outfile: string }) => {
    fs.mkdirSync(path.dirname(outfile), { recursive: true });
    fs.writeFileSync(outfile, "// mocked proxy entrypoint\n");
  }),
}));

/**
 * The compute runtime starts index.js at the artifact root and ignores the
 * manifest entrypoint, so a monorepo bundle (laid out repoRoot-relative, with
 * the real entrypoint at <packagePath>/index.js) needs a root shim that loads it.
 */
describe("generateCompute (compute-root entrypoint)", () => {
  let repoRoot: string;
  let amplifyDir: string;

  beforeEach(async () => {
    repoRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "compute-gen-root-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(repoRoot, { recursive: true, force: true });
  });

  async function makeCtx(projectDir: string): Promise<BuildContext> {
    const distDir = path.join(projectDir, ".next");
    await fsp.mkdir(distDir, { recursive: true });
    amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(amplifyDir, { recursive: true });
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
      repoRoot,
      distDir,
      config: {},
      nextVersion: "16.3.0",
      buildId: "test-build",
    } as BuildContext;
  }

  function computeDir(): string {
    return path.join(amplifyDir, "compute", "default");
  }

  // Replace the mocked proxy with a module that reports where it loaded from.
  function makeNestedEntrypointObservable(nestedEntrypoint: string): void {
    fs.writeFileSync(
      nestedEntrypoint,
      `console.log("loaded " + new URL(import.meta.url).pathname);\n`,
    );
  }

  it("writes a root index.js that loads the nested monorepo entrypoint", async () => {
    const ctx = await makeCtx(path.join(repoRoot, "apps", "web"));

    await generateCompute(ctx, amplifyDir, "default");

    const nested = path.join(computeDir(), "apps", "web", "index.js");
    const root = path.join(computeDir(), "index.js");
    expect(fs.existsSync(nested)).toBe(true);
    expect(fs.readFileSync(root, "utf-8")).toContain(
      'import("./apps/web/index.js")',
    );

    makeNestedEntrypointObservable(nested);
    const output = execFileSync(process.execPath, [root], {
      cwd: computeDir(),
      encoding: "utf-8",
    });
    expect(output.trim()).toBe(`loaded ${fs.realpathSync(nested)}`);
  });

  it("loads the nested entrypoint even when the compute root is an ES module scope", async () => {
    // A traced repo-root package.json can declare "type": "module", which
    // makes the root shim ESM; the relative dynamic import must still work.
    const ctx = await makeCtx(path.join(repoRoot, "apps", "web"));
    await generateCompute(ctx, amplifyDir, "default");
    fs.writeFileSync(
      path.join(computeDir(), "package.json"),
      JSON.stringify({ type: "module" }),
    );

    const nested = path.join(computeDir(), "apps", "web", "index.js");
    makeNestedEntrypointObservable(nested);
    const output = execFileSync(
      process.execPath,
      [path.join(computeDir(), "index.js")],
      { cwd: computeDir(), encoding: "utf-8" },
    );
    expect(output.trim()).toBe(`loaded ${fs.realpathSync(nested)}`);
  });

  it("writes no shim for a single-package app, whose entrypoint is already at the root", async () => {
    const ctx = await makeCtx(repoRoot);

    await generateCompute(ctx, amplifyDir, "default");

    expect(fs.readFileSync(path.join(computeDir(), "index.js"), "utf-8")).toBe(
      "// mocked proxy entrypoint\n",
    );
  });

  it("fails rather than overwrite a traced repo-root index.js", async () => {
    const ctx = await makeCtx(path.join(repoRoot, "apps", "web"));
    // A repo-root index.js traced by a route lands at the compute root.
    fs.writeFileSync(path.join(repoRoot, "index.js"), "// repo root\n");
    const routeNftDir = path.join(ctx.distDir, "server", "app");
    await fsp.mkdir(routeNftDir, { recursive: true });
    await fsp.writeFile(
      path.join(routeNftDir, "page.js.nft.json"),
      JSON.stringify({
        version: 1,
        files: [path.relative(routeNftDir, path.join(repoRoot, "index.js"))],
      }),
    );

    await expect(generateCompute(ctx, amplifyDir, "default")).rejects.toThrow(
      /already exists/,
    );
  });
});

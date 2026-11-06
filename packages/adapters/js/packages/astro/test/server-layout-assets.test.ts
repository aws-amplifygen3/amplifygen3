import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { StaticAssetProcessor } from "../src/adapter/static_asset_processor";
import { ComputeGenerator } from "../src/adapter/compute_generator";
import { isStaticBuildOutput } from "../src/adapter/build_output";
import type { AstroBuildOutput } from "../src/types/astro_types";

/**
 * A build that ships a server but prerendered every page.
 *
 * Two flags describe two different things, and this is the combination where they
 * disagree: `buildMode` is the dist layout Astro emitted, `staticOutput` is whether
 * the app ships a server. An `output: "server"` app whose pages are all prerendered
 * — middleware, or a custom image endpoint, keeps the compute alive — emits the
 * SERVER layout (`dist/client/` + `dist/server/`) while every route reports as
 * prerendered, so it arrives as `buildMode: "static"` with `staticOutput: false`.
 *
 * Anything that treats the layout flag as "no server needed" breaks such a build.
 */
function serverLayoutAllPrerendered(): AstroBuildOutput {
  return {
    buildMode: "static",
    staticOutput: false,
    pages: {
      "/": {
        path: "/",
        isStatic: true,
        isDynamic: false,
        htmlPath: "index.html",
      },
    },
    ssrRoutes: {},
    // Named explicitly so the processor's own verification step is a real
    // assertion: these must be present in the output tree.
    staticAssets: ["_astro/app.CafeBabe.js", "_astro/app.CafeBabe.css"],
    clientScripts: [],
    astroVersion: "5.17.3",
    trailingSlash: "ignore",
    basePath: "",
  };
}

let distDir: string;
let outDir: string;

beforeEach(async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "astro-server-layout-"));
  distDir = path.join(tmp, "dist");
  outDir = path.join(tmp, "static");

  // The server layout, exactly as Astro emits it with
  // `adapterFeatures.buildOutput: "server"`.
  await fs.outputFile(
    path.join(distDir, "client", "_astro", "app.CafeBabe.js"),
    "console.log('hydrate')",
  );
  await fs.outputFile(
    path.join(distDir, "client", "_astro", "app.CafeBabe.css"),
    "body{color:red}",
  );
  await fs.outputFile(
    path.join(distDir, "client", "index.html"),
    "<link rel=stylesheet href=/_astro/app.CafeBabe.css><h1>home</h1>",
  );
  // A `public/` file: Astro puts these under `dist/client/` too in this layout.
  await fs.outputFile(path.join(distDir, "client", "photo.png"), "PNG");
  await fs.outputFile(
    path.join(distDir, "server", "entry.mjs"),
    "export const handler = () => new Response('ok')",
  );
});

afterEach(async () => {
  await fs.remove(path.dirname(distDir));
});

describe("server-layout assets survive staticOutput: false", () => {
  it("copies dist/client/ even when the layout flag says static", async () => {
    // Skipping the copy here shipped HTML whose CSS, JS and images all 404 —
    // `verifyAssetReferences` throws "Missing static assets in output" instead.
    const processor = new StaticAssetProcessor(distDir, outDir, "");
    await processor.processAssets(serverLayoutAllPrerendered());

    expect(
      await fs.pathExists(path.join(outDir, "_astro", "app.CafeBabe.js")),
    ).toBe(true);
    expect(
      await fs.pathExists(path.join(outDir, "_astro", "app.CafeBabe.css")),
    ).toBe(true);
    expect(await fs.pathExists(path.join(outDir, "photo.png"))).toBe(true);
    expect(await fs.pathExists(path.join(outDir, "index.html"))).toBe(true);
  });

  it("still copies dist/client/ for an ordinary hybrid build", async () => {
    const processor = new StaticAssetProcessor(distDir, outDir, "");
    await processor.processAssets({
      ...serverLayoutAllPrerendered(),
      buildMode: "hybrid",
      staticOutput: false,
    });

    expect(
      await fs.pathExists(path.join(outDir, "_astro", "app.CafeBabe.js")),
    ).toBe(true);
  });

  it("is a no-op, not a failure, when there is no dist/client/", async () => {
    // A true static layout (no adapter) has no `client/` directory. The copy asks
    // the disk rather than a flag, so there is nothing to skip and nothing to fail.
    await fs.remove(path.join(distDir, "client"));
    await fs.outputFile(path.join(distDir, "index.html"), "<h1>home</h1>");
    await fs.outputFile(
      path.join(distDir, "_astro", "app.CafeBabe.js"),
      "console.log('hydrate')",
    );
    await fs.outputFile(
      path.join(distDir, "_astro", "app.CafeBabe.css"),
      "body{color:red}",
    );

    const processor = new StaticAssetProcessor(distDir, outDir, "");
    await processor.processAssets(serverLayoutAllPrerendered());

    expect(
      await fs.pathExists(path.join(outDir, "_astro", "app.CafeBabe.js")),
    ).toBe(true);
  });
});

describe("one rule decides whether a server is shipped", () => {
  it("reads staticOutput when set, and the layout only as a fallback", () => {
    expect(isStaticBuildOutput(serverLayoutAllPrerendered())).toBe(false);
    expect(
      isStaticBuildOutput({
        ...serverLayoutAllPrerendered(),
        buildMode: "hybrid",
        staticOutput: true,
      }),
    ).toBe(true);

    // Layout-only callers (the compatibility shim, older tests) still work.
    const layoutOnly = serverLayoutAllPrerendered();
    delete (layoutOnly as { staticOutput?: boolean }).staticOutput;
    expect(isStaticBuildOutput(layoutOnly)).toBe(true);
    expect(isStaticBuildOutput({ ...layoutOnly, buildMode: "hybrid" })).toBe(
      false,
    );
  });

  it("is the ONLY thing the compute generator stubs on", async () => {
    // The manifest declares `compute["default"]` for any build that ships a
    // server, including one with no on-demand routes at all. A generator that
    // stubbed on a different condition than the manifest declares on left that
    // compute answering every request with a bare 404 — so the two read the same
    // helper, and no `buildMode` test may creep back in beside it.
    const source = await fs.readFile(
      new URL("../src/adapter/compute_generator.ts", import.meta.url),
      "utf-8",
    );
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");

    const stubGates =
      code.match(/if\s*\([^{}]*\)\s*\{\s*await this\.createStubServerEntry/g) ??
      [];
    expect(stubGates).toHaveLength(1);
    expect(stubGates[0]).toContain("isStaticBuildOutput(buildOutput)");

    // And the decision is not duplicated with a layout test anywhere in the
    // bundle path.
    expect(code).not.toMatch(/buildMode\s*===\s*"static"/);
  });

  it("bundles a real server for a prerendered build that still ships one", async () => {
    // The behavioural half of the assertion above: a build with NO on-demand
    // routes whose `staticOutput` is false must still get the Astro runtime and
    // the app's error pages, because the manifest points traffic at it.
    const appRoot = await fs.mkdtemp(path.join(os.tmpdir(), "astro-prerend-"));
    try {
      await fs.outputFile(
        path.join(appRoot, "dist", "server", "entry.mjs"),
        "export const handler = () => new Response('real server');\n",
      );
      await fs.outputFile(
        path.join(appRoot, "dist", "client", "404.html"),
        "<h1>branded 404</h1>",
      );

      const outputDir = path.join(appRoot, ".amplify");
      await new ComputeGenerator(appRoot, outputDir, "default").generateCompute(
        { ...serverLayoutAllPrerendered(), staticAssets: [] },
      );

      const computeDir = path.join(outputDir, "compute", "default");
      const entry = await fs.readFile(
        path.join(computeDir, "server", "entry.mjs"),
        "utf-8",
      );
      expect(entry).not.toContain("Stub server entry");
      expect(entry).toContain("real server");
      // Reached copyErrorPages too, so a miss can still answer with the app's page.
      expect(await fs.pathExists(path.join(computeDir, "404.html"))).toBe(true);
    } finally {
      await fs.remove(appRoot);
    }
  });
});

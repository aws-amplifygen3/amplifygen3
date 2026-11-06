import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { StaticAssetProcessor } from "../src/adapter/static_asset_processor";
import type { AstroBuildOutput } from "../src/types/astro_types";

/**
 * Amplify's static layer resolves `/<path>` to `<path>/index.html` but NOT to
 * `<path>.html`. Verified against a deployment: with `build.format: "file"`,
 * `/about` and `/about/` both returned 404 while `/about.html` returned 200 — so
 * EVERY non-root page was unreachable. The same gap hid the 404 page, which Astro
 * emits flat even in `directory` format, so `/404` 404'd.
 *
 * The processor mirrors each flat page to its directory-index form, which is the
 * shape the platform already serves. After this, all of `/about`, `/about/`,
 * `/about.html` and `/404` returned 200 on the same deployment.
 */
describe("StaticAssetProcessor flat HTML mirroring", () => {
  let distDir: string;
  let outputDir: string;

  const buildOutput: AstroBuildOutput = {
    buildMode: "hybrid",
    pages: {},
    ssrRoutes: {},
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.17.3",
    basePath: "",
  };

  beforeEach(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "astro-flat-html-"));
    distDir = path.join(root, "dist");
    outputDir = path.join(root, "static");
    await fs.ensureDir(distDir);
    await fs.ensureDir(outputDir);
  });

  afterEach(async () => {
    await fs.remove(path.dirname(distDir));
  });

  async function process(files: Record<string, string>): Promise<void> {
    for (const [rel, contents] of Object.entries(files)) {
      const target = path.join(outputDir, rel);
      await fs.ensureDir(path.dirname(target));
      await fs.writeFile(target, contents);
    }
    await new StaticAssetProcessor(distDir, outputDir).processAssets(
      buildOutput,
    );
  }

  it("mirrors a flat page so its extensionless URL resolves", async () => {
    await process({ "about.html": "<h1>about</h1>" });

    expect(
      await fs.readFile(path.join(outputDir, "about", "index.html"), "utf-8"),
    ).toBe("<h1>about</h1>");
    // The flat file stays: with `build.format: "file"` Astro's own links point at
    // `/about.html`.
    expect(await fs.pathExists(path.join(outputDir, "about.html"))).toBe(true);
  });

  it("mirrors the flat 404 page Astro emits even in directory format", async () => {
    await process({ "404.html": "<h1>branded</h1>" });

    expect(
      await fs.readFile(path.join(outputDir, "404", "index.html"), "utf-8"),
    ).toBe("<h1>branded</h1>");
  });

  it("mirrors nested pages", async () => {
    await process({ "blog/post.html": "<h1>post</h1>" });

    expect(
      await fs.pathExists(path.join(outputDir, "blog", "post", "index.html")),
    ).toBe(true);
  });

  it("never clobbers a real page that already owns the directory index", async () => {
    // A project can contain both; `about/index.html` is what Astro routed.
    await process({
      "about.html": "<h1>flat</h1>",
      "about/index.html": "<h1>routed</h1>",
    });

    expect(
      await fs.readFile(path.join(outputDir, "about", "index.html"), "utf-8"),
    ).toBe("<h1>routed</h1>");
  });

  it("leaves index.html alone rather than nesting it", async () => {
    await process({ "index.html": "<h1>home</h1>" });

    expect(
      await fs.pathExists(path.join(outputDir, "index", "index.html")),
    ).toBe(false);
  });

  it("ignores non-HTML files", async () => {
    await process({ "photo.png": "binary", "data.json": "{}" });

    expect(
      await fs.pathExists(path.join(outputDir, "photo", "index.html")),
    ).toBe(false);
    expect(
      await fs.pathExists(path.join(outputDir, "data", "index.html")),
    ).toBe(false);
  });
});

describe("StaticAssetProcessor base path relocation", () => {
  let distDir: string;
  let outputDir: string;

  const buildOutput: AstroBuildOutput = {
    buildMode: "hybrid",
    pages: {},
    ssrRoutes: {},
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.17.3",
    basePath: "",
  };

  beforeEach(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "astro-base-"));
    distDir = path.join(root, "dist");
    outputDir = path.join(root, "static");
    await fs.ensureDir(distDir);
    await fs.ensureDir(outputDir);
  });

  afterEach(async () => {
    await fs.remove(path.dirname(distDir));
  });

  it("moves the tree under the base so base-prefixed routes resolve", async () => {
    // Astro emits `about/index.html` regardless of `base`, while the manifest
    // routes carry it (`^/docs/about(?:\/)?$`). Without this the two never meet:
    // on a real deployment EVERY path under the base 404'd while the site
    // answered at `/`, a URL the app does not believe in.
    await fs.writeFile(path.join(outputDir, "index.html"), "<h1>home</h1>");
    await fs.ensureDir(path.join(outputDir, "about"));
    await fs.writeFile(
      path.join(outputDir, "about", "index.html"),
      "<h1>about</h1>",
    );

    await new StaticAssetProcessor(distDir, outputDir, "/docs").processAssets(
      buildOutput,
    );

    expect(
      await fs.readFile(path.join(outputDir, "docs", "index.html"), "utf-8"),
    ).toBe("<h1>home</h1>");
    expect(
      await fs.pathExists(path.join(outputDir, "docs", "about", "index.html")),
    ).toBe(true);
    // Nothing is left at the root: the app is not served there.
    expect(await fs.pathExists(path.join(outputDir, "index.html"))).toBe(false);
  });

  it("handles a nested base", async () => {
    await fs.writeFile(path.join(outputDir, "index.html"), "<h1>home</h1>");

    await new StaticAssetProcessor(distDir, outputDir, "/a/b").processAssets(
      buildOutput,
    );

    expect(
      await fs.pathExists(path.join(outputDir, "a", "b", "index.html")),
    ).toBe(true);
  });

  it("leaves the tree in place with no base", async () => {
    await fs.writeFile(path.join(outputDir, "index.html"), "<h1>home</h1>");

    await new StaticAssetProcessor(distDir, outputDir).processAssets(
      buildOutput,
    );

    expect(await fs.pathExists(path.join(outputDir, "index.html"))).toBe(true);
  });
});

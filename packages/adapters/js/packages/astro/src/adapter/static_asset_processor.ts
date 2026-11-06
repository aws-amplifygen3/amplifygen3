import fs from "fs-extra";
import * as path from "path";
import { AstroBuildOutput } from "../types/astro_types.js";
import { ErrorPageInfo, detectErrorPages } from "./astro_build_analyzer.js";

export class StaticAssetProcessor {
  private distPath: string;
  private outputDir: string;
  private basePath: string;

  constructor(distPath: string, outputDir: string, basePath: string = "") {
    this.distPath = distPath;
    this.outputDir = outputDir;
    this.basePath = basePath;
  }

  async processAssets(buildOutput: AstroBuildOutput): Promise<void> {
    // Ensure output directory exists
    try {
      await fs.ensureDir(this.outputDir);
    } catch (error) {
      throw new Error(
        `Cannot create output directory ${this.outputDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Copy HTML pages preserving structure
    await this.copyHTMLPages(buildOutput);

    // Copy _astro/ directory (hashed assets)
    await this.copyAstroAssets();

    // Copy `dist/client/`, where a server-layout build puts every hashed asset
    // and every `public/` file.
    //
    // Deliberately gated on nothing: `copyClientAssets` already returns early when
    // the directory is absent, so the emitted layout answers the only question that
    // was ever being asked. Gating it on `buildMode` conflated the layout with
    // "ships a server" — an `output: "server"` app whose pages are all prerendered
    // arrives here as `buildMode: "static"` with a real `dist/client/`, and skipping
    // the copy shipped HTML whose CSS, JS and images all 404.
    await this.copyClientAssets();

    // Copy public files (fonts, images, etc.)
    await this.copyPublicFiles();

    // Copy error pages (404.html, 500.html) to static output
    await this.copyErrorPages();

    // Make flat `X.html` files reachable at `/X`
    await this.mirrorFlatHtmlAsDirectoryIndex();

    // Verify all asset references are present
    await this.verifyAssetReferences(buildOutput);

    // Serve the tree at the app's base path
    await this.relocateUnderBasePath();
  }

  /**
   * Moves the whole static tree under the app's `base`, so a request for
   * `/<base>/<path>` finds `<base>/<path>` in the static output.
   *
   * Astro emits `about/index.html` regardless of `base` — it expects the host to
   * mount the tree there — while the manifest routes carry it
   * (`^/docs/about(?:\/)?$`). Without this the two never meet: verified on a
   * deployment, every path under the base 404'd while the site answered at `/`.
   *
   * Runs last so the copy and verification steps above keep working in terms of the
   * emitted layout.
   */
  private async relocateUnderBasePath(): Promise<void> {
    const base = this.basePath.replace(/^\/+|\/+$/g, "");
    if (base === "") return;

    const staging = `${this.outputDir}.base-staging`;
    await fs.remove(staging);
    await fs.move(this.outputDir, staging);
    const target = path.join(this.outputDir, base);
    await fs.ensureDir(path.dirname(target));
    await fs.move(staging, target);
  }

  /**
   * Writes `X/index.html` beside every flat `X.html`, so the emitted page is
   * reachable at the URL the manifest routes it under.
   *
   * The static layer resolves `/<path>` to `<path>/index.html` but NOT to
   * `<path>.html`. Verified on a deployment: `/about` and `/about/` both 404'd while
   * `/about.html` returned 200. That breaks two ordinary configurations —
   * `build.format: "file"`, which emits `about.html` for every page, and the flat
   * `404.html` Astro emits even in `directory` format.
   *
   * The flat file is kept as well: with `build.format: "file"` Astro's own links
   * point at `/about.html`.
   */
  private async mirrorFlatHtmlAsDirectoryIndex(): Promise<void> {
    const mirror = async (dir: string): Promise<void> => {
      let entries: string[];
      try {
        entries = await fs.readdir(dir);
      } catch {
        return;
      }

      for (const entry of entries) {
        const full = path.join(dir, entry);
        const stat = await fs.stat(full);
        if (stat.isDirectory()) {
          await mirror(full);
          continue;
        }
        // `index.html` is already the directory index for its own directory.
        if (!entry.endsWith(".html") || entry === "index.html") continue;

        const indexForm = path.join(
          full.slice(0, -".html".length),
          "index.html",
        );
        // Never clobber a real page: a project can contain both `about.html` and
        // `about/index.html`, and the latter is what Astro routed.
        if (await fs.pathExists(indexForm)) continue;
        await fs.ensureDir(path.dirname(indexForm));
        await fs.copy(full, indexForm);
      }
    };

    await mirror(this.outputDir);
  }

  async copyHTMLPages(buildOutput: AstroBuildOutput): Promise<void> {
    // Copy all HTML pages from the build output
    // In static mode: copy all pages
    // In hybrid mode: only copy pages marked as static (pre-rendered)
    // In server mode: no HTML pages to copy (all SSR)
    for (const [routePath, pageInfo] of Object.entries(buildOutput.pages)) {
      // Skip non-static pages (SSR pages in hybrid/server mode)
      // if (!pageInfo.isStatic) {
      //   continue;
      // }

      // In hybrid builds, HTML pages live under dist/client/ but htmlPath
      // is flattened (e.g. "about/index.html" not "client/about/index.html").
      // Try the direct path first, then fall back to client/.
      let sourcePath = path.join(this.distPath, pageInfo.htmlPath);
      if (!(await fs.pathExists(sourcePath))) {
        const clientSourcePath = path.join(
          this.distPath,
          "client",
          pageInfo.htmlPath,
        );
        if (await fs.pathExists(clientSourcePath)) {
          sourcePath = clientSourcePath;
        }
      }

      const destPath = path.join(this.outputDir, pageInfo.htmlPath);

      try {
        // Ensure destination directory exists
        await fs.ensureDir(path.dirname(destPath));

        // Copy the HTML file
        await fs.copy(sourcePath, destPath, { overwrite: true });
      } catch (error) {
        throw new Error(
          `Failed to copy ${sourcePath} to ${destPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async copyAstroAssets(): Promise<void> {
    const astroPath = path.join(this.distPath, "_astro");

    // Check if _astro directory exists
    if (!(await fs.pathExists(astroPath))) {
      // _astro directory is optional, so just return if it doesn't exist
      return;
    }

    const destPath = path.join(this.outputDir, "_astro");

    try {
      // Copy the entire _astro directory
      await fs.copy(astroPath, destPath, { overwrite: true });
    } catch (error) {
      throw new Error(
        `Failed to copy ${astroPath} to ${destPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async copyClientAssets(): Promise<void> {
    const clientPath = path.join(this.distPath, "client");

    // Check if client directory exists (for SSR/hybrid builds)
    if (!(await fs.pathExists(clientPath))) {
      return;
    }

    try {
      // Copy the contents of client/ directly into the static output root
      // so that dist/client/_astro/foo.js becomes static/_astro/foo.js
      // (not static/client/_astro/foo.js)
      await fs.copy(clientPath, this.outputDir, { overwrite: true });
    } catch (error) {
      throw new Error(
        `Failed to copy ${clientPath} to ${this.outputDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async copyPublicFiles(): Promise<void> {
    // In Astro, public files are copied to the root of dist/ during build
    // We need to copy all non-HTML, non-_astro, non-server, non-client files
    await this.copyPublicFilesRecursive(this.distPath, "");
  }

  private async copyPublicFilesRecursive(
    sourceDir: string,
    relativePath: string,
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(sourceDir, { withFileTypes: true });
    } catch (error) {
      throw new Error(
        `Insufficient permissions to read ${sourceDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    for (const entry of entries) {
      const sourcePath = path.join(sourceDir, entry.name);
      const relPath = path.join(relativePath, entry.name);

      // Skip directories that are handled separately
      if (entry.isDirectory()) {
        const skipDirs = ["server", "client", "_astro"];
        if (skipDirs.includes(entry.name)) {
          continue;
        }

        // Recursively copy subdirectories
        await this.copyPublicFilesRecursive(sourcePath, relPath);
      } else {
        // Skip HTML files (handled by copyHTMLPages)
        if (entry.name.endsWith(".html")) {
          continue;
        }

        // Copy the file
        const destPath = path.join(this.outputDir, relPath);

        try {
          await fs.ensureDir(path.dirname(destPath));
          await fs.copy(sourcePath, destPath, { overwrite: true });
        } catch (error) {
          throw new Error(
            `Failed to copy ${sourcePath} to ${destPath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }

  async copyErrorPages(): Promise<void> {
    const errorPages = detectErrorPages(this.distPath);
    for (const errorPage of errorPages) {
      const destPath = path.join(this.outputDir, errorPage.destFilename);
      try {
        await fs.copy(errorPage.sourcePath, destPath, { overwrite: true });
      } catch (error) {
        throw new Error(
          `Failed to copy error page ${errorPage.sourcePath} to ${destPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async verifyAssetReferences(buildOutput: AstroBuildOutput): Promise<void> {
    // Verify that all static assets referenced in the build output exist in the output directory
    const missingAssets: string[] = [];

    for (const asset of buildOutput.staticAssets) {
      const assetPath = path.join(this.outputDir, asset);

      try {
        if (!(await fs.pathExists(assetPath))) {
          missingAssets.push(asset);
        }
      } catch (error) {
        throw new Error(
          `Failed to verify asset ${asset}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (missingAssets.length > 0) {
      throw new Error(
        `Missing static assets in output: ${missingAssets.join(", ")}`,
      );
    }

    // Verify HTML pages exist (only for static pages in hybrid/static mode)
    for (const [routePath, pageInfo] of Object.entries(buildOutput.pages)) {
      // Only verify static pages (skip SSR pages in hybrid/server mode)
      if (!pageInfo.isStatic) {
        continue;
      }

      const htmlPath = path.join(this.outputDir, pageInfo.htmlPath);

      try {
        if (!(await fs.pathExists(htmlPath))) {
          throw new Error(
            `Missing HTML page in output: ${pageInfo.htmlPath} (route: ${routePath})`,
          );
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes("Missing HTML page")
        ) {
          throw error;
        }
        throw new Error(
          `Failed to verify HTML page ${pageInfo.htmlPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

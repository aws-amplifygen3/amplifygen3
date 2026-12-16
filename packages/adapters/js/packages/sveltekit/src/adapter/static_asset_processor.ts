import type { Builder } from "@sveltejs/kit";
import { kitConfig } from "./kit_config.js";
import fs from "fs-extra";
import * as path from "path";
import { validateStaticAssetSizes } from "./size_validator.js";

export class StaticAssetProcessor {
  private outputDir: string;
  private staticDir: string;
  /** URL paths (leading `/`) of the client files written outside `_app/`. */
  private publicAssetPaths: string[] = [];

  constructor(outputDir: string, staticDir: string) {
    this.outputDir = outputDir;
    this.staticDir = staticDir;
  }

  async writeAssets(builder: Builder): Promise<void> {
    const kit = kitConfig(builder);
    const base = kit.paths.base;
    // Hosting resolves static URLs from the static root. SvelteKit's writers
    // omit paths.base, so place their output under it explicitly.
    const staticRoot = path.resolve(this.staticDir);
    const destination = path.resolve(staticRoot, base.slice(1));
    const relative = path.relative(staticRoot, destination);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(
        `SvelteKit paths.base resolves outside the static directory: ${base}`,
      );
    }
    const clientFiles = builder.writeClient(destination);
    const prerenderedFiles = new Set(builder.writePrerendered(destination));
    // writePrerendered also copies the <meta refresh> stub SvelteKit writes for
    // every redirect the crawler hit. The manifest routes none of those paths to
    // static (see ManifestGenerator), so the stubs would be dead files — and a
    // dead file that reads "location.href=/login" is still worth not shipping.
    // Only those stubs are removed: prerendered assets (sitemap.xml) and
    // dependencies (__data.json, fetched endpoints) are legitimate output.
    for (const redirectPath of builder.prerendered.redirects.keys()) {
      const file = redirectStubFile(redirectPath, base);
      if (prerenderedFiles.has(file)) {
        fs.removeSync(path.join(destination, file));
      }
    }
    this.publicAssetPaths = collectPublicAssetPaths(clientFiles, kit.appDir);
  }

  async validateSizes(): Promise<void> {
    validateStaticAssetSizes(this.staticDir);
  }

  /**
   * The files `writeClient` copied from the app's `static/` directory (and the
   * service worker), as URL paths. The `_app/` build output is excluded: the
   * manifest claims the whole app directory with its own routes.
   */
  getPublicAssetPaths(): string[] {
    return [...this.publicAssetPaths];
  }
}

/**
 * Filters `writeClient`'s returned file list down to the public assets — every
 * file that is not under the hashed app directory — and turns each into a URL
 * path. Sorted so manifest output is stable.
 */
export function collectPublicAssetPaths(
  clientFiles: readonly string[],
  appDir: string,
): string[] {
  const appPrefix = `${trimSlashes(appDir)}/`;
  const paths = new Set<string>();
  for (const file of clientFiles) {
    const rel = file.split("\\").join("/").replace(/^\/+/, "");
    if (!rel || rel.startsWith(appPrefix)) continue;
    paths.add(`/${rel}`);
  }
  return [...paths].sort();
}

/**
 * The file SvelteKit writes for a prerendered redirect, relative to the static
 * output: `output_filename(path, true)` in kit's prerender.js — the path with
 * the base stripped, plus `.html` (or `index.html` after a trailing slash).
 */
export function redirectStubFile(redirectPath: string, base: string): string {
  const file = redirectPath.slice(base.length + 1) || "index.html";
  if (file.endsWith(".html")) return file;
  return file + (file.endsWith("/") ? "index.html" : ".html");
}

/** `value` without leading or trailing `/` characters. */
function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "/") start++;
  while (end > start && value[end - 1] === "/") end--;
  return value.slice(start, end);
}

import logger from "@opennextjs/aws/logger.js";
import fsExtra from "fs-extra";
import fs from "node:fs";
import path from "node:path";

import { readPrerenderManifest } from "./build_analyzer.js";
import type { PrerenderedPageInfo, ErrorPageInfo } from "./types.js";

export function copyStaticAssets(
  assetsSource: string,
  staticDest: string,
): void {
  if (!fs.existsSync(assetsSource)) {
    throw new Error(
      `[Next.js] Static asset copy failed: directory not found at ${assetsSource}. Ensure the upstream build produced assets.`,
    );
  }
  try {
    fsExtra.copySync(assetsSource, staticDest);
  } catch (err) {
    throw new Error(
      `[Next.js] Static asset copy failed: ${err instanceof Error ? err.message : String(err)} from ${assetsSource} to ${staticDest}. Check disk space and permissions.`,
    );
  }
  logger.info(`Copied assets to ${staticDest}`);
}

/**
 * Detects prerendered pages from the Next.js build output.
 * Only includes pages with `initialRevalidateSeconds === false` (fully static, no ISR).
 * Excludes internal routes (_not-found, _global-error) and routes with error status codes.
 */
export function detectPrerenderedPages(
  appBuildOutputPath: string,
): PrerenderedPageInfo[] {
  const manifest = readPrerenderManifest(appBuildOutputPath);
  if (!manifest) return [];

  const serverDir = path.join(appBuildOutputPath, ".next", "server");
  const pages: PrerenderedPageInfo[] = [];

  for (const [routePath, entry] of Object.entries(manifest.routes)) {
    // Only fully static pages (no ISR)
    if (entry.initialRevalidateSeconds !== false) continue;
    // Skip PPR pages — the shell is prerendered but dynamic holes need
    // server streaming, so these must route to compute.
    if (entry.experimentalPPR) continue;
    // Skip internal/error routes
    if (
      routePath.startsWith("/_") ||
      entry.initialStatus === 404 ||
      entry.initialStatus === 500
    )
      continue;
    // Skip pages with user-defined cache tags — they need compute routing
    // so that x-amplify-cache-tags is set and tag-based purge works.
    if (hasUserCacheTags(routePath, serverDir)) continue;

    const htmlFileName =
      routePath === "/" ? "index.html" : `${routePath.slice(1)}.html`;
    // Only detect app-router prerendered pages — static-first routing rules
    // are emitted inside the app-path-routes-manifest loop, so pages-router
    // routes would be copied but never matched, silently wasting space.
    const appSourcePath = path.join(serverDir, "app", htmlFileName);
    if (!fs.existsSync(appSourcePath)) continue;
    const sourcePath = appSourcePath;

    pages.push({
      routePath,
      sourcePath,
      destPath: htmlFileName,
    });
  }

  return pages;
}

export function copyPrerenderedPages(
  pages: PrerenderedPageInfo[],
  staticDir: string,
  basePath: string,
): void {
  if (pages.length === 0) return;

  for (const page of pages) {
    const destDir = path.join(staticDir, basePath, path.dirname(page.destPath));
    fs.mkdirSync(destDir, { recursive: true });
    const destPath = path.join(staticDir, basePath, page.destPath);
    try {
      fs.copyFileSync(page.sourcePath, destPath);
    } catch (err) {
      throw new Error(
        `[Next.js] Prerendered page copy failed: could not copy ${page.sourcePath} — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Detects pre-rendered error pages from the Next.js build output.
 * Checks app/_not-found.html first (App Router), falls back to pages/404.html (Pages Router).
 * The 500 page is only sourced from pages/500.html (_global-error.html is excluded).
 */
export function detectErrorPages(appBuildOutputPath: string): ErrorPageInfo[] {
  const serverDir = path.join(appBuildOutputPath, ".next", "server");
  const errorPages: ErrorPageInfo[] = [];

  const appNotFound = path.join(serverDir, "app", "_not-found.html");
  const pages404 = path.join(serverDir, "pages", "404.html");

  if (fs.existsSync(appNotFound)) {
    errorPages.push({
      sourcePath: appNotFound,
      destFilename: "404.html",
      statusCode: 404,
    });
  } else if (fs.existsSync(pages404)) {
    errorPages.push({
      sourcePath: pages404,
      destFilename: "404.html",
      statusCode: 404,
    });
  }

  const pages500 = path.join(serverDir, "pages", "500.html");
  if (fs.existsSync(pages500)) {
    errorPages.push({
      sourcePath: pages500,
      destFilename: "500.html",
      statusCode: 500,
    });
  }

  return errorPages;
}

const NEXT_INTERNAL_TAG_PREFIX = "_N_T_";

function hasUserCacheTags(routePath: string, serverDir: string): boolean {
  const metaPath = path.join(
    serverDir,
    "app",
    routePath === "/" ? "index.meta" : `${routePath.slice(1)}.meta`,
  );
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
    const tags: string = meta?.headers?.["x-next-cache-tags"] ?? "";
    return tags
      .split(",")
      .some((t: string) => t && !t.startsWith(NEXT_INTERNAL_TAG_PREFIX));
  } catch {
    return false;
  }
}

export function copyErrorPages(
  errorPages: ErrorPageInfo[],
  staticDir: string,
  basePath: string,
): void {
  if (errorPages.length === 0) return;

  fs.mkdirSync(path.join(staticDir, basePath), { recursive: true });

  for (const errorPage of errorPages) {
    const destPath = path.join(staticDir, basePath, errorPage.destFilename);
    try {
      fs.copyFileSync(errorPage.sourcePath, destPath);
    } catch (err) {
      throw new Error(
        `[Next.js] Error page copy failed: could not copy ${errorPage.sourcePath} — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

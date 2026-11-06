import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type {
  AdapterOutputs,
  PrerenderOutput,
  StaticFileOutput,
} from "./types.js";
import { hasUserCacheTags } from "./cache-tags.js";
import { assertRealPathInsideRoot } from "./filepath-validator.js";
import { prerenderDestFilename, stripBasePath } from "./manifest-generator.js";

const LOG_PREFIX = "[nextjs]";

export interface StaticAssetResult {
  staticDir: string;
  copiedCount: number;
  /**
   * Absolute destination paths of prerenders whose filename differs from their
   * URL (`<static>/about.html` for `/about`, `lab/opengraph-image.png` for
   * `/lab/opengraph-image`). A same-named `public/` file would serve a
   * DIFFERENT URL, so the public copy must not silently skip onto them — see
   * copyPublicAssets. A prerender whose filename equals its URL (`/robots.txt`)
   * is not listed: a public file there serves the same URL and is skipped.
   */
  prerenderedHtmlPaths: Set<string>;
}

export class PublicAssetCollisionError extends Error {
  private constructor(message: string) {
    super(message);
    this.name = "PublicAssetCollisionError";
  }

  static typeMismatch(
    srcPath: string,
    destPath: string,
    publicKind: "file" | "directory",
  ): PublicAssetCollisionError {
    const generatedKind = publicKind === "file" ? "directory" : "file";
    return new PublicAssetCollisionError(
      `${LOG_PREFIX} public/ asset collides with generated route output: ` +
        `public ${publicKind} "${srcPath}" cannot be copied over generated ${generatedKind} "${destPath}". ` +
        `A static/ path cannot be both a file and a directory. ` +
        `Rename the public/ asset or the conflicting route so they do not share a path.`,
    );
  }

  static prerenderShadow(
    srcPath: string,
    destPath: string,
  ): PublicAssetCollisionError {
    return new PublicAssetCollisionError(
      `${LOG_PREFIX} public/ file collides with a prerendered page: ` +
        `public file "${srcPath}" and a prerendered page both map to "${destPath}", ` +
        `but they serve different URLs (the page is served at its route, the public file at its own .html path). ` +
        `Copying either would make one URL serve the other's content. ` +
        `Rename the public/ file or the conflicting page so they do not share a path.`,
    );
  }
}

/**
 * Copies the project's `public/` folder into the static output.
 *
 * Next.js's adapter API does not surface `public/` files in
 * `outputs.staticFiles` (that array only carries hashed `.next/static/...`
 * build assets), so the adapter must copy them itself — the same requirement
 * `output: "standalone"` places on self-hosted deployments. Public files are
 * served from the site root, so they land at `<staticDir>/<basePath>`.
 *
 * Must run after the build assets are in place. A destination that is already
 * occupied falls into one of three cases:
 *
 *   1. Same URL, same content owner — a `public/robots.txt` under a
 *      `/robots.txt` route, or a hashed `_next/static` asset. The generated
 *      output owns that exact URL and wins; the public file is skipped
 *      silently, matching Next.js routing.
 *   2. File-vs-directory type mismatch — `public/docs` (file) vs a generated
 *      `static/docs/` directory (or the reverse). Separate URL namespaces, but
 *      the flat static tree cannot hold both a `docs` file and a `docs/`
 *      directory. Unrepresentable, so we throw rather than drop a side.
 *   3. Prerender shadow — a prerendered `/about` page is materialized at
 *      `static/about.html`, which is the SAME disk path a `public/about.html`
 *      file (URL `/about.html`) lands at, yet the two serve different URLs with
 *      different bytes. Silently skipping would make `/about.html` serve the
 *      page HTML. Also unrepresentable, so we throw. `prerenderedHtmlPaths`
 *      (from processStaticAssets) marks exactly these destinations.
 *
 * Throwing surfaces cases 2 and 3 with a specific message instead of the opaque
 * `ERR_FS_CP_*` abort a plain `fs.cp` would produce.
 *
 * Separately, a public file can be shadowed at the URL level with NO disk
 * collision: `public/about` serves `/about`, but a generated `/about` route
 * matches before the catch-all static rule, so `static/about` is never reached.
 * `routeOwnedUrlPaths` lists those URLs; such files are skipped so they do not
 * become dead bytes that still count toward `validateStaticAssetSizes`.
 *
 * Symlinks are dereferenced (inlined as content), matching `processStaticAssets`
 * and the source-scan security model, so no symlink survives to trip the output
 * filepath scan. Escaping and cyclic symlinks are rejected by the source scan
 * before this copy runs.
 *
 * A missing `public/` folder is a no-op.
 */
export async function copyPublicAssets(
  projectDir: string,
  amplifyStaticDir: string,
  basePath: string,
  prerenderedHtmlPaths: Set<string> = new Set(),
  routeOwnedUrlPaths: Set<string> = new Set(),
): Promise<void> {
  const publicDir = path.join(projectDir, "public");
  if (!fs.existsSync(publicDir)) return;

  const destDir = path.join(amplifyStaticDir, basePath);
  await fsp.mkdir(destDir, { recursive: true });
  await copyPublicTree(
    publicDir,
    destDir,
    publicDir,
    prerenderedHtmlPaths,
    routeOwnedUrlPaths,
  );

  console.log(`${LOG_PREFIX} Copied public/ assets to ${destDir}`);
}

// The URL a public file is served at: "/" + its path relative to public/, with
// POSIX separators (Next serves public/foo/bar.png at /foo/bar.png verbatim).
function publicUrlPath(publicRoot: string, srcPath: string): string {
  const rel = path.relative(publicRoot, srcPath);
  return "/" + rel.split(path.sep).join("/");
}

/**
 * Copies an `output: "export"` static site (`exportOutDir`, e.g. `<project>/out`)
 * into the Amplify static output. An export build is a complete, server-less tree
 * (per-route HTML, `_next/static`, 404.html) that Next writes root-relative even
 * under basePath, so it lands at `<amplifyStaticDir>/<basePath>` — matching how the
 * manifest's static routes carry basePath.
 *
 * Symlinks are dereferenced (inlined as content); each copied file's real path
 * is checked to stay inside `repoRoot` (`fs.copyFile` follows symlinks, and the
 * source scan already ran on the tree, but the copy-site guard also catches a
 * `..` escape). Escaping/cyclic symlinks were rejected by the source scan first.
 */
export async function copyStaticExport(
  exportOutDir: string,
  amplifyStaticDir: string,
  basePath: string,
  repoRoot: string,
): Promise<number> {
  const destDir = path.join(amplifyStaticDir, basePath);
  await fsp.mkdir(destDir, { recursive: true });
  const copied = await copyExportTree(exportOutDir, destDir, repoRoot);
  console.log(
    `${LOG_PREFIX} Copied static export (${copied} file(s)) to ${destDir}`,
  );
  return copied;
}

async function copyExportTree(
  src: string,
  dest: string,
  repoRoot: string,
): Promise<number> {
  let copied = 0;
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    // stat (not lstat) dereferences symlinks; a broken/escaping link would have
    // been rejected by the source scan already, so a failure here is skipped.
    const srcStat = await statOrNull(srcPath);
    if (!srcStat) continue;

    if (srcStat.isDirectory()) {
      await fsp.mkdir(destPath, { recursive: true });
      copied += await copyExportTree(srcPath, destPath, repoRoot);
    } else {
      assertRealPathInsideRoot(
        repoRoot,
        srcPath,
        `static export file "${srcPath}"`,
      );
      await fsp.copyFile(srcPath, destPath);
      copied++;
    }
  }
  return copied;
}

async function statOrNull(target: string): Promise<fs.Stats | null> {
  try {
    return await fsp.stat(target);
  } catch {
    return null;
  }
}

async function copyPublicTree(
  src: string,
  dest: string,
  publicRoot: string,
  prerenderedHtmlPaths: Set<string>,
  routeOwnedUrlPaths: Set<string>,
): Promise<void> {
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    // stat (not lstat) dereferences symlinks; a broken/escaping link would have
    // been rejected by the source scan already, so a failure here is skipped.
    const srcStat = await statOrNull(srcPath);
    if (!srcStat) continue;

    const destStat = await statOrNull(destPath);

    if (srcStat.isDirectory()) {
      if (destStat && !destStat.isDirectory()) {
        throw PublicAssetCollisionError.typeMismatch(
          srcPath,
          destPath,
          "directory",
        );
      }
      await fsp.mkdir(destPath, { recursive: true });
      await copyPublicTree(
        srcPath,
        destPath,
        publicRoot,
        prerenderedHtmlPaths,
        routeOwnedUrlPaths,
      );
    } else {
      // A generated directory of the same name is an unrepresentable type
      // mismatch and must fail loudly.
      if (destStat?.isDirectory()) {
        throw PublicAssetCollisionError.typeMismatch(srcPath, destPath, "file");
      }
      // A prerendered page materialized at this exact path serves a different
      // URL than this public file would (/about vs /about.html), so skipping
      // would silently serve the wrong bytes — fail loudly instead.
      if (destStat && prerenderedHtmlPaths.has(destPath)) {
        throw PublicAssetCollisionError.prerenderShadow(srcPath, destPath);
      }
      // A generated route already owns this file's URL ahead of the catch-all
      // static rule (e.g. public/about vs the /about page), so the copied file
      // would be unreachable dead bytes that still count toward size validation.
      // Skip it — no disk collision, purely a URL-level shadow.
      if (routeOwnedUrlPaths.has(publicUrlPath(publicRoot, srcPath))) continue;
      // Any other same-name generated file owns the same URL (Next route
      // shadows a public file, or a hashed _next/static asset), so skip it.
      if (destStat) continue;
      await fsp.copyFile(srcPath, destPath);
    }
  }
}

export async function processStaticAssets(
  outputs: AdapterOutputs,
  distDir: string,
  amplifyStaticDir: string,
  basePath: string,
  repoRoot: string,
): Promise<StaticAssetResult> {
  await fsp.mkdir(amplifyStaticDir, { recursive: true });
  let copiedCount = 0;
  const prerenderedHtmlPaths = new Set<string>();

  // Copy all static files reported by the adapter API. These filePaths live
  // under .next; fs.copyFile dereferences symlinks, and the Stage-0 scan skips
  // .next directory symlinks, so enforce repo-root containment at the copy site.
  for (const staticFile of outputs.staticFiles) {
    if (!staticFile.filePath || !fs.existsSync(staticFile.filePath)) continue;
    assertRealPathInsideRoot(
      repoRoot,
      staticFile.filePath,
      `static file "${staticFile.pathname}"`,
    );

    const destPath = resolveStaticDestination(
      staticFile.pathname,
      amplifyStaticDir,
    );
    const destDir = path.dirname(destPath);
    await fsp.mkdir(destDir, { recursive: true });
    await fsp.copyFile(staticFile.filePath, destPath);
    copiedCount++;
  }

  // Copy prerendered pages that are fully static (no ISR, no PPR, no user cache tags)
  for (const prerender of outputs.prerenders) {
    if (!isFullyStaticPrerender(prerender, distDir)) continue;
    // pathname carries basePath (e.g. /docs/faq); normalize to basePath-relative
    // so the .html lands at <staticDir>/<basePath>/<relative>.html — the exact
    // location the manifest's prerender rewrite targetUri points at. The "/_"
    // internal-route filter also needs the stripped path (/docs/_error → /_error).
    const routePath = stripBasePath(prerender.pathname, basePath);
    if (routePath.startsWith("/_")) continue;

    const fallback = prerender.fallback;
    if (!fallback?.filePath || !fs.existsSync(fallback.filePath)) continue;
    assertRealPathInsideRoot(
      repoRoot,
      fallback.filePath,
      `prerendered page "${prerender.pathname}"`,
    );

    const destFilename = prerenderDestFilename(
      routePath,
      fallback.initialHeaders?.["content-type"],
    );
    if (destFilename === null) continue;
    const destPath = path.join(amplifyStaticDir, basePath, destFilename);
    const destDir = path.dirname(destPath);
    await fsp.mkdir(destDir, { recursive: true });
    await fsp.copyFile(fallback.filePath, destPath);
    if (destFilename !== routePath.slice(1)) {
      prerenderedHtmlPaths.add(destPath);
    }
    copiedCount++;
  }

  console.log(
    `${LOG_PREFIX} Copied ${copiedCount} static asset(s) to ${amplifyStaticDir}`,
  );
  return { staticDir: amplifyStaticDir, copiedCount, prerenderedHtmlPaths };
}

function resolveStaticDestination(pathname: string, staticDir: string): string {
  // Static files already include /_next/static/... paths
  // Map them directly to the static output directory
  const relativePath = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  return path.join(staticDir, relativePath);
}

function isFullyStaticPrerender(
  prerender: PrerenderOutput,
  distDir: string,
): boolean {
  if (prerender.config.renderingMode === "PARTIALLY_STATIC") return false;
  if (prerender.fallback?.initialRevalidate !== false) return false;
  if (prerender.fallback?.postponedState) return false;
  if (hasUserCacheTags(prerender.pathname, distDir)) return false;
  return true;
}

import fs from "fs-extra";
import * as nodefs from "node:fs/promises";
import * as path from "path";

/**
 * Copies static assets from Astro's build output to the .amplify/static/ directory.
 *
 * Astro's output structure:
 * - Static mode: dist/ contains HTML + _astro/ (hashed assets)
 * - Hybrid/Server mode: dist/client/ contains static assets, dist/server/ contains SSR
 *
 * We copy everything that should be served statically into .amplify/static/.
 */
export async function copyStaticAssets(
  distDir: string,
  staticDir: string,
): Promise<void> {
  await fs.ensureDir(staticDir);

  // In server/hybrid mode, static assets are in dist/client/
  const clientDir = path.join(distDir, "client");
  const hasClientDir = await fs.pathExists(clientDir);

  if (hasClientDir) {
    // Server/hybrid mode: copy client/ contents to static/
    await fs.copy(clientDir, staticDir, { overwrite: true });
  } else {
    // Static mode: copy dist/ contents to static/, excluding server/
    await copyStaticModeAssets(distDir, staticDir);
  }
}

/**
 * For static-only builds, copies all files from dist/ to static/,
 * excluding the server/ directory.
 */
async function copyStaticModeAssets(
  distDir: string,
  staticDir: string,
): Promise<void> {
  const entries = await nodefs.readdir(distDir, { withFileTypes: true });
  for (const entry of entries) {
    // Skip server directory — not static content
    if (entry.name === "server") continue;

    const sourcePath = path.join(distDir, entry.name);
    const destPath = path.join(staticDir, entry.name);
    await fs.copy(sourcePath, destPath, { overwrite: true });
  }
}

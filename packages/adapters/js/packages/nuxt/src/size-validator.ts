import fs from "node:fs";
import path from "node:path";

/**
 * Amplify hosting limits. Kept as named exports so tests can assert against the
 * real thresholds rather than duplicating the numbers.
 *
 * These are the platform's limits, not Nitro's — Nitro has no knowledge of them,
 * which is why this validation cannot be delegated to the `node-server` preset
 * the way bundling and prerendering are.
 */
export const COMPUTE_BUNDLE_SIZE_LIMIT = 250 * 1024 * 1024;
export const STATIC_ASSET_SIZE_LIMIT = 100 * 1024 * 1024;

const BYTES_PER_MB = 1024 * 1024;

function toMB(bytes: number, decimals = 1): string {
  return (bytes / BYTES_PER_MB).toFixed(decimals);
}

function getDirectorySize(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += getDirectorySize(fullPath);
    } else {
      total += fs.statSync(fullPath).size;
    }
  }
  return total;
}

/**
 * Throws when the compute bundle exceeds the deployable size limit.
 *
 * A missing directory is not an error: a static-only build (`ssr: false`) emits
 * no compute at all, and the caller should not have to special-case that.
 */
export function validateComputeBundleSize(
  computeDir: string,
  limitBytes: number = COMPUTE_BUNDLE_SIZE_LIMIT,
): void {
  if (!fs.existsSync(computeDir)) return;
  const totalSize = getDirectorySize(computeDir);
  if (totalSize > limitBytes) {
    throw new Error(
      `[nuxt] Compute bundle size validation failed: ${toMB(totalSize)} MB ` +
        `exceeds the ${toMB(limitBytes, 0)} MB limit for ${computeDir}. ` +
        `Nitro bundles the server, so the usual causes are a large dependency ` +
        `pulled into the server bundle or assets committed under server/. ` +
        `Check for unused dependencies, and consider Nitro's ` +
        `\`externals\` options to keep large packages out of the bundle.`,
    );
  }
}

/**
 * Throws when any single static asset exceeds the per-file limit. Recurses.
 *
 * Per-file rather than total: the platform limits individual asset size, and
 * reporting the offending path is what makes the failure actionable.
 */
export function validateStaticAssetSizes(
  staticDir: string,
  limitBytes: number = STATIC_ASSET_SIZE_LIMIT,
): void {
  if (!fs.existsSync(staticDir)) return;
  for (const entry of fs.readdirSync(staticDir, { withFileTypes: true })) {
    const fullPath = path.join(staticDir, entry.name);
    if (entry.isDirectory()) {
      validateStaticAssetSizes(fullPath, limitBytes);
    } else {
      const size = fs.statSync(fullPath).size;
      if (size > limitBytes) {
        throw new Error(
          `[nuxt] Static asset size validation failed: ${fullPath} is ` +
            `${toMB(size)} MB, exceeding the ${toMB(limitBytes, 0)} MB limit. ` +
            `Optimize or remove the oversized file.`,
        );
      }
    }
  }
}

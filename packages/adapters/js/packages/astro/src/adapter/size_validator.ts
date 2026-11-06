import * as fs from "fs";
import * as path from "path";

export const COMPUTE_BUNDLE_SIZE_LIMIT = 250 * 1024 * 1024; // 250 MB
export const STATIC_ASSET_SIZE_LIMIT = 100 * 1024 * 1024; // 100 MB per file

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
 * Validates that the total size of the compute bundle directory does not exceed the limit.
 * Throws with actual size and limit on failure.
 */
export function validateComputeBundleSize(
  computeDir: string,
  limitBytes: number = COMPUTE_BUNDLE_SIZE_LIMIT,
): void {
  const totalSize = getDirectorySize(computeDir);
  if (totalSize > limitBytes) {
    throw new Error(
      `[Astro] Compute bundle size validation failed: ${toMB(totalSize)} MB exceeds the ${toMB(limitBytes, 0)} MB limit for ${computeDir}. Reduce bundle size by removing unused dependencies or enabling tree-shaking.`,
    );
  }
}

/**
 * Validates that no individual static asset file exceeds the limit.
 * Recursively checks all files in the directory.
 * Throws with file path, actual size, and limit on failure.
 */
export function validateStaticAssetSizes(
  staticDir: string,
  limitBytes: number = STATIC_ASSET_SIZE_LIMIT,
): void {
  for (const entry of fs.readdirSync(staticDir, { withFileTypes: true })) {
    const fullPath = path.join(staticDir, entry.name);
    if (entry.isDirectory()) {
      validateStaticAssetSizes(fullPath, limitBytes);
    } else {
      const size = fs.statSync(fullPath).size;
      if (size > limitBytes) {
        throw new Error(
          `[Astro] Static asset size validation failed: ${fullPath} is ${toMB(size)} MB, exceeding the ${toMB(limitBytes, 0)} MB limit. Optimize or remove the oversized file.`,
        );
      }
    }
  }
}

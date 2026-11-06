import * as fs from "fs";
import * as path from "path";

export const COMPUTE_BUNDLE_SIZE_LIMIT = 250 * 1024 * 1024; // 262,144,000 bytes
export const STATIC_ASSET_SIZE_LIMIT = 100 * 1024 * 1024; // 104,857,600 bytes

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

export function validateStaticAssetSizes(staticDir: string): void {
  for (const entry of fs.readdirSync(staticDir, { withFileTypes: true })) {
    const fullPath = path.join(staticDir, entry.name);
    if (entry.isDirectory()) {
      validateStaticAssetSizes(fullPath);
    } else {
      const size = fs.statSync(fullPath).size;
      if (size > STATIC_ASSET_SIZE_LIMIT) {
        throw new Error(
          `[sveltekit] Static processing failed: File ${fullPath} is ${toMB(size)} MB, exceeding the ${toMB(STATIC_ASSET_SIZE_LIMIT, 0)} MB limit.`,
        );
      }
    }
  }
}

export function validateComputeBundleSize(computeDir: string): void {
  const totalSize = getDirectorySize(computeDir);
  if (totalSize > COMPUTE_BUNDLE_SIZE_LIMIT) {
    throw new Error(
      `[sveltekit] Compute bundling failed: Bundle size is ${toMB(totalSize)} MB, exceeding the ${toMB(COMPUTE_BUNDLE_SIZE_LIMIT, 0)} MB limit.`,
    );
  }
}

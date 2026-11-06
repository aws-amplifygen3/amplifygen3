import fs from "node:fs";
import path from "node:path";

const COMPUTE_BUNDLE_SIZE_LIMIT = 250 * 1024 * 1024;
const STATIC_ASSET_SIZE_LIMIT = 100 * 1024 * 1024;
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

export function validateComputeBundleSize(
  computeDir: string,
  limitBytes: number = COMPUTE_BUNDLE_SIZE_LIMIT,
): void {
  if (!fs.existsSync(computeDir)) return;
  const totalSize = getDirectorySize(computeDir);
  if (totalSize > limitBytes) {
    throw new Error(
      `Compute bundle size validation failed: ${toMB(totalSize)} MB exceeds the ` +
        `${toMB(limitBytes, 0)} MB limit for ${computeDir}. ` +
        `A common cause is a stale build/dev cache left in the Next.js output ` +
        `directory (e.g. a large .next/dev from 'next dev', or .next/cache); ` +
        `try removing the output directory and rebuilding. Otherwise, reduce ` +
        `bundle size by removing unused dependencies or enabling tree-shaking.`,
    );
  }
}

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
          `Static asset size validation failed: ${fullPath} is ${toMB(size)} MB, ` +
            `exceeding the ${toMB(limitBytes, 0)} MB limit.`,
        );
      }
    }
  }
}

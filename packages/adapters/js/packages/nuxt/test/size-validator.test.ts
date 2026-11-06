import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  validateComputeBundleSize,
  validateStaticAssetSizes,
  COMPUTE_BUNDLE_SIZE_LIMIT,
  STATIC_ASSET_SIZE_LIMIT,
} from "../src/size-validator.js";

let tempDir: string;

beforeEach(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nuxt-size-validator-"));
});

afterEach(async () => {
  await fsp.rm(tempDir, { recursive: true, force: true });
});

async function writeFileOfSize(filePath: string, bytes: number): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, "x".repeat(bytes));
}

describe("the platform limits", () => {
  // Pinned so a change to either limit is a deliberate edit with a visible diff,
  // not a silent drift away from what the other four adapters enforce.
  it("are 250 MB of compute and 100 MB per static asset", () => {
    expect(COMPUTE_BUNDLE_SIZE_LIMIT).toBe(250 * 1024 * 1024);
    expect(STATIC_ASSET_SIZE_LIMIT).toBe(100 * 1024 * 1024);
  });
});

describe("validateComputeBundleSize", () => {
  // A static-only build (`ssr: false`) emits no compute directory at all. That is
  // a legitimate build, not a validation failure, so the caller does not have to
  // special-case it.
  it("passes when the compute directory does not exist", () => {
    expect(() =>
      validateComputeBundleSize(path.join(tempDir, "absent")),
    ).not.toThrow();
  });

  it("passes when the total is under the limit", async () => {
    await writeFileOfSize(path.join(tempDir, "index.js"), 100);
    expect(() => validateComputeBundleSize(tempDir, 512)).not.toThrow();
  });

  it("passes when the total exactly equals the limit", async () => {
    await writeFileOfSize(path.join(tempDir, "index.js"), 512);
    expect(() => validateComputeBundleSize(tempDir, 512)).not.toThrow();
  });

  it("throws when the total exceeds the limit", async () => {
    await writeFileOfSize(path.join(tempDir, "index.js"), 1024);
    expect(() => validateComputeBundleSize(tempDir, 512)).toThrow(
      /Compute bundle size validation failed/,
    );
  });

  // Nitro nests the server bundle (chunks/, node_modules/), so a non-recursive
  // sum would under-report and let an oversized bundle through.
  it("sums recursively across subdirectories", async () => {
    await writeFileOfSize(path.join(tempDir, "index.js"), 300);
    await writeFileOfSize(path.join(tempDir, "chunks", "deep", "a.mjs"), 300);
    expect(() => validateComputeBundleSize(tempDir, 500)).toThrow(
      /Compute bundle size validation failed/,
    );
  });

  it("names the directory and both sizes so the failure is actionable", async () => {
    await writeFileOfSize(path.join(tempDir, "big.js"), 2048);
    expect(() => validateComputeBundleSize(tempDir, 1024)).toThrow(
      new RegExp(`0\\.0 MB exceeds the 0 MB limit for ${tempDir}`),
    );
  });

  it("prefixes the error with [nuxt]", async () => {
    await writeFileOfSize(path.join(tempDir, "big.js"), 1024);
    expect(() => validateComputeBundleSize(tempDir, 512)).toThrow(/^\[nuxt\]/);
  });
});

describe("validateStaticAssetSizes", () => {
  it("passes when the static directory does not exist", () => {
    expect(() =>
      validateStaticAssetSizes(path.join(tempDir, "absent")),
    ).not.toThrow();
  });

  it("passes when every file is under the limit", async () => {
    await writeFileOfSize(path.join(tempDir, "app.css"), 100);
    await writeFileOfSize(path.join(tempDir, "app.js"), 200);
    expect(() => validateStaticAssetSizes(tempDir, 512)).not.toThrow();
  });

  it("passes when a file exactly equals the limit", async () => {
    await writeFileOfSize(path.join(tempDir, "exact.bin"), 512);
    expect(() => validateStaticAssetSizes(tempDir, 512)).not.toThrow();
  });

  // Per-file, not total: two 60 MB assets are both deployable, one 120 MB asset
  // is not. Summing would reject the first case and is the wrong check.
  it("does not sum files — only the individual file matters", async () => {
    await writeFileOfSize(path.join(tempDir, "a.bin"), 400);
    await writeFileOfSize(path.join(tempDir, "b.bin"), 400);
    expect(() => validateStaticAssetSizes(tempDir, 512)).not.toThrow();
  });

  it("throws when a single file exceeds the limit", async () => {
    await writeFileOfSize(path.join(tempDir, "huge.bin"), 1024);
    expect(() => validateStaticAssetSizes(tempDir, 512)).toThrow(
      /Static asset size validation failed/,
    );
  });

  it("names the offending file, not just the directory", async () => {
    await writeFileOfSize(path.join(tempDir, "oversized.png"), 1024);
    expect(() => validateStaticAssetSizes(tempDir, 512)).toThrow(
      /oversized\.png/,
    );
  });

  // Nitro emits hashed assets under _nuxt/, so the walk has to descend.
  it("recurses into subdirectories", async () => {
    await writeFileOfSize(path.join(tempDir, "_nuxt", "big.js"), 1024);
    expect(() => validateStaticAssetSizes(tempDir, 512)).toThrow(/big\.js/);
  });

  it("prefixes the error with [nuxt]", async () => {
    await writeFileOfSize(path.join(tempDir, "huge.bin"), 1024);
    expect(() => validateStaticAssetSizes(tempDir, 512)).toThrow(/^\[nuxt\]/);
  });
});

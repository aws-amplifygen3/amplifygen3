import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  validateComputeBundleSize,
  validateStaticAssetSizes,
} from "../src/size-validator.js";

describe("validateComputeBundleSize", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "size-validator-"));
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("passes when directory does not exist", () => {
    expect(() =>
      validateComputeBundleSize(path.join(tempDir, "nonexistent")),
    ).not.toThrow();
  });

  it("passes when total size is under the limit", async () => {
    const computeDir = path.join(tempDir, "compute");
    await fsp.mkdir(computeDir, { recursive: true });
    await fsp.writeFile(path.join(computeDir, "index.js"), "x".repeat(100));

    expect(() => validateComputeBundleSize(computeDir)).not.toThrow();
  });

  it("throws when total size exceeds limit", async () => {
    const computeDir = path.join(tempDir, "compute");
    await fsp.mkdir(computeDir, { recursive: true });
    await fsp.writeFile(path.join(computeDir, "big.js"), "x".repeat(1024));

    expect(() => validateComputeBundleSize(computeDir, 512)).toThrow(
      /Compute bundle size validation failed/,
    );
  });

  it("sums sizes recursively across subdirectories", async () => {
    const computeDir = path.join(tempDir, "compute");
    const subDir = path.join(computeDir, "nested", "deep");
    await fsp.mkdir(subDir, { recursive: true });
    await fsp.writeFile(path.join(computeDir, "a.js"), "x".repeat(300));
    await fsp.writeFile(path.join(subDir, "b.js"), "x".repeat(300));

    expect(() => validateComputeBundleSize(computeDir, 500)).toThrow(
      /Compute bundle size validation failed/,
    );
  });

  it("passes when total equals but does not exceed limit", async () => {
    const computeDir = path.join(tempDir, "compute");
    await fsp.mkdir(computeDir, { recursive: true });
    await fsp.writeFile(path.join(computeDir, "exact.js"), "x".repeat(100));

    expect(() => validateComputeBundleSize(computeDir, 100)).not.toThrow();
  });
});

describe("validateStaticAssetSizes", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "size-validator-"));
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("passes when directory does not exist", () => {
    expect(() =>
      validateStaticAssetSizes(path.join(tempDir, "nonexistent")),
    ).not.toThrow();
  });

  it("passes when all files are under the limit", async () => {
    const staticDir = path.join(tempDir, "static");
    await fsp.mkdir(staticDir, { recursive: true });
    await fsp.writeFile(path.join(staticDir, "small.css"), "body{}");

    expect(() => validateStaticAssetSizes(staticDir)).not.toThrow();
  });

  it("throws when a single file exceeds the per-file limit", async () => {
    const staticDir = path.join(tempDir, "static");
    await fsp.mkdir(staticDir, { recursive: true });
    await fsp.writeFile(path.join(staticDir, "huge.bin"), "x".repeat(2048));

    expect(() => validateStaticAssetSizes(staticDir, 1024)).toThrow(
      /Static asset size validation failed/,
    );
    expect(() => validateStaticAssetSizes(staticDir, 1024)).toThrow(/huge.bin/);
  });

  it("checks files recursively in subdirectories", async () => {
    const staticDir = path.join(tempDir, "static");
    const nested = path.join(staticDir, "sub", "deep");
    await fsp.mkdir(nested, { recursive: true });
    await fsp.writeFile(path.join(nested, "large.dat"), "x".repeat(500));

    expect(() => validateStaticAssetSizes(staticDir, 200)).toThrow(/large.dat/);
  });

  it("passes when files are exactly at the limit", async () => {
    const staticDir = path.join(tempDir, "static");
    await fsp.mkdir(staticDir, { recursive: true });
    await fsp.writeFile(path.join(staticDir, "exact.js"), "x".repeat(100));

    expect(() => validateStaticAssetSizes(staticDir, 100)).not.toThrow();
  });
});

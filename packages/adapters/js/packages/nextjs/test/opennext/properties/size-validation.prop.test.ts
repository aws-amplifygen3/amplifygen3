import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("node:fs");

import fs from "node:fs";
import {
  validateComputeBundleSize,
  validateStaticAssetSizes,
  COMPUTE_BUNDLE_SIZE_LIMIT,
  STATIC_ASSET_SIZE_LIMIT,
} from "../../../src/opennext/createAmplifyBundle.js";

function mockDirectoryWithFiles(fileSizes: number[]) {
  const entries = fileSizes.map((size, i) => ({
    name: `file-${i}.js`,
    isDirectory: () => false,
  }));

  vi.mocked(fs.readdirSync).mockReturnValue(entries as any);
  let callIndex = 0;
  vi.mocked(fs.statSync).mockImplementation(() => {
    const size = fileSizes[callIndex++] ?? 0;
    return { size } as any;
  });
}

describe("Compute bundle size threshold", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const MB = 1024 * 1024;

  const underLimitCases = [
    { name: "empty directory", sizes: [] as number[] },
    { name: "single small file", sizes: [1 * MB] },
    { name: "multiple files totaling 100 MB", sizes: [50 * MB, 50 * MB] },
    { name: "between 250 MB and 512 MB", sizes: [150 * MB, 150 * MB] },
    { name: "exactly at 512 MB limit", sizes: [256 * MB, 256 * MB] },
    { name: "many small files", sizes: Array(100).fill(1 * MB) },
  ];

  for (const { name, sizes } of underLimitCases) {
    it(`should not throw when ${name} (total: ${sizes.reduce((a, b) => a + b, 0) / MB} MB)`, () => {
      mockDirectoryWithFiles(sizes);
      expect(() =>
        validateComputeBundleSize("/compute", COMPUTE_BUNDLE_SIZE_LIMIT),
      ).not.toThrow();
    });
  }

  const overLimitCases = [
    { name: "single file over limit", sizes: [513 * MB] },
    { name: "two files totaling 600 MB", sizes: [300 * MB, 300 * MB] },
    { name: "many files totaling 600 MB", sizes: Array(60).fill(10 * MB) },
    { name: "just over limit by 1 byte", sizes: [512 * MB + 1] },
  ];

  for (const { name, sizes } of overLimitCases) {
    it(`should throw when ${name} (total: ${(sizes.reduce((a, b) => a + b, 0) / MB).toFixed(1)} MB)`, () => {
      mockDirectoryWithFiles(sizes);
      expect(() =>
        validateComputeBundleSize("/compute", COMPUTE_BUNDLE_SIZE_LIMIT),
      ).toThrow(/Compute bundle size validation failed/);
    });
  }

  it("error message contains actual size and limit", () => {
    mockDirectoryWithFiles([600 * MB]);
    try {
      validateComputeBundleSize("/compute", COMPUTE_BUNDLE_SIZE_LIMIT);
      expect.unreachable("should have thrown");
    } catch (e: any) {
      expect(e.message).toContain("600.0 MB");
      expect(e.message).toContain("512 MB");
      expect(e.message).toContain("/compute");
    }
  });
});

describe("Static asset individual size threshold", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const MB = 1024 * 1024;

  function mockStaticFiles(files: { name: string; size: number }[]) {
    const entries = files.map((f) => ({
      name: f.name,
      isDirectory: () => false,
    }));
    vi.mocked(fs.readdirSync).mockReturnValue(entries as any);
    let callIndex = 0;
    vi.mocked(fs.statSync).mockImplementation(() => {
      const size = files[callIndex++]?.size ?? 0;
      return { size } as any;
    });
  }

  const validCases = [
    {
      name: "all files under limit",
      files: [
        { name: "a.js", size: 50 * MB },
        { name: "b.css", size: 99 * MB },
      ],
    },
    {
      name: "exactly at 100 MB limit",
      files: [{ name: "exact.js", size: 100 * MB }],
    },
    { name: "empty directory", files: [] as { name: string; size: number }[] },
    {
      name: "many small files",
      files: Array.from({ length: 50 }, (_, i) => ({
        name: `file-${i}.js`,
        size: 1 * MB,
      })),
    },
  ];

  for (const { name, files } of validCases) {
    it(`should not throw when ${name}`, () => {
      mockStaticFiles(files);
      expect(() =>
        validateStaticAssetSizes("/static", STATIC_ASSET_SIZE_LIMIT),
      ).not.toThrow();
    });
  }

  const invalidCases = [
    {
      name: "single file over limit",
      files: [{ name: "huge.bin", size: 101 * MB }],
    },
    {
      name: "one over among many under",
      files: [
        { name: "small.js", size: 1 * MB },
        { name: "big.bin", size: 150 * MB },
      ],
    },
    {
      name: "just over limit by 1 byte",
      files: [{ name: "edge.bin", size: 100 * MB + 1 }],
    },
  ];

  for (const { name, files } of invalidCases) {
    it(`should throw when ${name}`, () => {
      mockStaticFiles(files);
      expect(() =>
        validateStaticAssetSizes("/static", STATIC_ASSET_SIZE_LIMIT),
      ).toThrow(/Static asset size validation failed/);
    });
  }

  it("error message contains file path and size", () => {
    mockStaticFiles([{ name: "large-image.png", size: 150 * MB }]);
    try {
      validateStaticAssetSizes("/static", STATIC_ASSET_SIZE_LIMIT);
      expect.unreachable("should have thrown");
    } catch (e: any) {
      expect(e.message).toContain("large-image.png");
      expect(e.message).toContain("150.0 MB");
      expect(e.message).toContain("100 MB");
    }
  });
});

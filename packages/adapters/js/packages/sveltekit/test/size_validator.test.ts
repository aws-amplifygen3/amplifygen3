import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COMPUTE_BUNDLE_SIZE_LIMIT,
  validateComputeBundleSize,
} from "../src/adapter/size_validator.js";

const MB = 1024 * 1024;
const tempDirs: string[] = [];
afterEach(() =>
  tempDirs
    .splice(0)
    .forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })),
);

// Sparse file: the size counts toward the bundle, but no data is written.
function computeDirWithFile(bytes: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "svk-size-"));
  tempDirs.push(dir);
  const fd = fs.openSync(path.join(dir, "big.js"), "w");
  fs.writeSync(fd, Buffer.alloc(1), 0, 1, bytes - 1);
  fs.closeSync(fd);
  return dir;
}

describe("validateComputeBundleSize", () => {
  it("allows 512 MB of compute", () => {
    expect(COMPUTE_BUNDLE_SIZE_LIMIT).toBe(512 * MB);
  });

  it("passes a 300 MB bundle", () => {
    expect(() =>
      validateComputeBundleSize(computeDirWithFile(300 * MB)),
    ).not.toThrow();
  });

  it("rejects a bundle over 512 MB and names the limit", () => {
    expect(() =>
      validateComputeBundleSize(computeDirWithFile(513 * MB)),
    ).toThrow(/exceeding the 512 MB limit/);
  });
});

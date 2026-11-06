import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { hasUserCacheTags } from "../src/cache-tags.js";

describe("hasUserCacheTags", () => {
  let tempDir: string;
  let distDir: string;
  let metaDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cache-tags-"));
    distDir = path.join(tempDir, ".next");
    metaDir = path.join(distDir, "server", "app");
    await fsp.mkdir(metaDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("returns true when meta file has user-defined cache tags", async () => {
    await fsp.writeFile(
      path.join(metaDir, "tagged-page.meta"),
      JSON.stringify({
        headers: {
          "x-next-cache-tags":
            "_N_T_/layout,_N_T_/tagged-page/page,_N_T_/tagged-page,my-tag",
        },
      }),
    );

    expect(hasUserCacheTags("/tagged-page", distDir)).toBe(true);
  });

  it("returns false when meta file has only internal tags", async () => {
    await fsp.writeFile(
      path.join(metaDir, "plain-page.meta"),
      JSON.stringify({
        headers: {
          "x-next-cache-tags":
            "_N_T_/layout,_N_T_/plain-page/page,_N_T_/plain-page",
        },
      }),
    );

    expect(hasUserCacheTags("/plain-page", distDir)).toBe(false);
  });

  it("returns false when meta file does not exist", () => {
    expect(hasUserCacheTags("/nonexistent", distDir)).toBe(false);
  });

  it("returns false when meta file has no x-next-cache-tags header", async () => {
    await fsp.writeFile(
      path.join(metaDir, "no-tags.meta"),
      JSON.stringify({
        headers: { "content-type": "text/html" },
      }),
    );

    expect(hasUserCacheTags("/no-tags", distDir)).toBe(false);
  });

  it("returns false when meta file has empty tags", async () => {
    await fsp.writeFile(
      path.join(metaDir, "empty-tags.meta"),
      JSON.stringify({
        headers: { "x-next-cache-tags": "" },
      }),
    );

    expect(hasUserCacheTags("/empty-tags", distDir)).toBe(false);
  });

  it("handles root pathname correctly", async () => {
    await fsp.writeFile(
      path.join(metaDir, "index.meta"),
      JSON.stringify({
        headers: {
          "x-next-cache-tags": "_N_T_/layout,_N_T_/page,_N_T_/,user-tag",
        },
      }),
    );

    expect(hasUserCacheTags("/", distDir)).toBe(true);
  });

  it("returns true with multiple user tags", async () => {
    await fsp.writeFile(
      path.join(metaDir, "multi.meta"),
      JSON.stringify({
        headers: {
          "x-next-cache-tags":
            "_N_T_/layout,_N_T_/multi/page,tag-a,tag-b,tag-c",
        },
      }),
    );

    expect(hasUserCacheTags("/multi", distDir)).toBe(true);
  });

  it("returns false when meta file is invalid JSON", async () => {
    await fsp.writeFile(path.join(metaDir, "bad.meta"), "not json");

    expect(hasUserCacheTags("/bad", distDir)).toBe(false);
  });
});

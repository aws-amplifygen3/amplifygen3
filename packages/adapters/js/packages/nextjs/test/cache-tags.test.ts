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

    expect(hasUserCacheTags({ pathname: "/tagged-page" }, distDir)).toBe(true);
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

    expect(hasUserCacheTags({ pathname: "/plain-page" }, distDir)).toBe(false);
  });

  it("returns false when meta file does not exist", () => {
    expect(hasUserCacheTags({ pathname: "/nonexistent" }, distDir)).toBe(false);
  });

  it("returns false when meta file has no x-next-cache-tags header", async () => {
    await fsp.writeFile(
      path.join(metaDir, "no-tags.meta"),
      JSON.stringify({
        headers: { "content-type": "text/html" },
      }),
    );

    expect(hasUserCacheTags({ pathname: "/no-tags" }, distDir)).toBe(false);
  });

  it("returns false when meta file has empty tags", async () => {
    await fsp.writeFile(
      path.join(metaDir, "empty-tags.meta"),
      JSON.stringify({
        headers: { "x-next-cache-tags": "" },
      }),
    );

    expect(hasUserCacheTags({ pathname: "/empty-tags" }, distDir)).toBe(false);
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

    expect(hasUserCacheTags({ pathname: "/" }, distDir)).toBe(true);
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

    expect(hasUserCacheTags({ pathname: "/multi" }, distDir)).toBe(true);
  });

  it("returns false when meta file is invalid JSON", async () => {
    await fsp.writeFile(path.join(metaDir, "bad.meta"), "not json");

    expect(hasUserCacheTags({ pathname: "/bad" }, distDir)).toBe(false);
  });

  describe("from the headers Next's adapter API reports", () => {
    // Next >= 16.4 writes an adapter build's prerenders under
    // server/route-cache/, not server/app/, so the `.meta` path is not where
    // the file is. `fallback.initialHeaders` carries the same headers and is
    // layout-independent; it wins when present.
    it("finds a user tag in fallback.initialHeaders without touching disk", () => {
      const prerender = {
        pathname: "/anywhere",
        fallback: {
          initialHeaders: { "x-next-cache-tags": "_N_T_/anywhere,products" },
        },
      };
      expect(hasUserCacheTags(prerender, "/nonexistent-dist")).toBe(true);
    });

    it("reports no user tag from headers with only internal tags", () => {
      const prerender = {
        pathname: "/anywhere",
        fallback: {
          initialHeaders: {
            "x-next-cache-tags": "_N_T_/layout,_N_T_/anywhere",
          },
        },
      };
      expect(hasUserCacheTags(prerender, "/nonexistent-dist")).toBe(false);
    });

    it("prefers the reported headers over a .meta file on disk", async () => {
      await fsp.writeFile(
        path.join(metaDir, "conflict.meta"),
        JSON.stringify({
          headers: { "x-next-cache-tags": "_N_T_/conflict,user" },
        }),
      );
      const prerender = {
        pathname: "/conflict",
        fallback: { initialHeaders: { "x-next-cache-tags": "_N_T_/conflict" } },
      };
      expect(hasUserCacheTags(prerender, distDir)).toBe(false);
    });
  });
});

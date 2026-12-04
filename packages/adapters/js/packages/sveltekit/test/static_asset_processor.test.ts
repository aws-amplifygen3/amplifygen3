import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs-extra";
import path from "node:path";
import os from "node:os";
import type { Builder } from "@sveltejs/kit";
import { StaticAssetProcessor } from "../src/adapter/static_asset_processor.js";

const tempDirs: string[] = [];
afterEach(() => tempDirs.splice(0).forEach((dir) => fs.removeSync(dir)));

describe("static output placement", () => {
  it.each([
    "/../outside",
    "/app/../../outside",
    "/../static-sibling",
    "//outside",
  ])(
    "rejects an escaping base %j before calling either writer",
    async (base) => {
      const output = fs.mkdtempSync(path.join(os.tmpdir(), "sk-base-"));
      tempDirs.push(output);
      const writeClient = vi.fn(() => []);
      const writePrerendered = vi.fn(() => []);
      const builder = {
        config: { kit: { paths: { base }, appDir: "_app" } },
        writeClient,
        writePrerendered,
        prerendered: { redirects: new Map() },
      } as unknown as Builder;
      const processor = new StaticAssetProcessor(
        output,
        path.join(output, "static"),
      );
      await expect(processor.writeAssets(builder)).rejects.toThrow(
        "outside the static directory",
      );
      expect(writeClient).not.toHaveBeenCalled();
      expect(writePrerendered).not.toHaveBeenCalled();
    },
  );

  it.each(["", "/app", "/nested/app", "/_app", "/app.v1"])(
    "places client and prerendered files under base %j and removes redirect stubs",
    async (base) => {
      const output = fs.mkdtempSync(path.join(os.tmpdir(), "sk-base-"));
      tempDirs.push(output);
      const staticDir = path.join(output, "static");
      const write = (destination: string, files: string[]) => {
        for (const file of files) {
          fs.outputFileSync(path.join(destination, file), file);
        }
        return files;
      };
      const builder = {
        config: { kit: { paths: { base }, appDir: "_app" } },
        writeClient: (destination: string) =>
          write(destination, ["_app/immutable/main.js", "robots.txt"]),
        writePrerendered: (destination: string) =>
          write(destination, ["about.html", "sitemap.xml", "account.html"]),
        prerendered: { redirects: new Map([[`${base}/account`, {}]]) },
      } as unknown as Builder;
      const processor = new StaticAssetProcessor(output, staticDir);
      await processor.writeAssets(builder);
      for (const file of [
        "_app/immutable/main.js",
        "robots.txt",
        "about.html",
        "sitemap.xml",
      ]) {
        expect(fs.readFileSync(path.join(staticDir, base, file), "utf8")).toBe(
          file,
        );
        if (base) expect(fs.existsSync(path.join(staticDir, file))).toBe(false);
      }
      expect(fs.existsSync(path.join(staticDir, base, "account.html"))).toBe(
        false,
      );
      expect(processor.getPublicAssetPaths()).toEqual(["/robots.txt"]);
    },
  );
});

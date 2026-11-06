import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, mkdir, rm, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  validateFilepaths,
  assertValidFilepaths,
} from "../src/filepath-validator.js";

describe("sveltekit adapter filepath validation", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "sveltekit-filepath-"));
    await mkdir(path.join(tmpDir, "static"), { recursive: true });
    await mkdir(path.join(tmpDir, "compute", "default"), { recursive: true });
    await writeFile(path.join(tmpDir, "static", "index.html"), "<html/>");
    await writeFile(
      path.join(tmpDir, "compute", "default", "index.js"),
      "exports.handler = () => {};",
    );
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("passes for a valid sveltekit output structure", () => {
    const manifest = {
      staticAssets: "static",
      compute: {
        default: {
          runtime: "NodeJs-24.x",
          directory: "compute/default",
          entrypoint: "index.js",
        },
      },
    };
    const result = validateFilepaths(tmpDir, manifest);
    expect(result.violations).toHaveLength(0);
  });

  it("throws when manifest declares an absolute staticAssets path", () => {
    const manifest = {
      staticAssets: "/usr/share/static",
      compute: {
        default: {
          runtime: "NodeJs-24.x",
          directory: "compute/default",
          entrypoint: "index.js",
        },
      },
    };
    expect(() =>
      assertValidFilepaths(validateFilepaths(tmpDir, manifest), "[sveltekit]"),
    ).toThrow(/FILEPATH VALIDATION FAILED/);
  });

  it("throws when a symlink points outside the output dir", async () => {
    const outsideDir = await mkdtemp(
      path.join(os.tmpdir(), "sveltekit-outside-"),
    );
    await writeFile(path.join(outsideDir, "secret.txt"), "leaked");
    await symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(tmpDir, "static", "secret.txt"),
    );

    const manifest = {
      staticAssets: "static",
      compute: {
        default: {
          runtime: "NodeJs-24.x",
          directory: "compute/default",
          entrypoint: "index.js",
        },
      },
    };
    expect(() =>
      assertValidFilepaths(validateFilepaths(tmpDir, manifest), "[sveltekit]"),
    ).toThrow(/FILEPATH VALIDATION FAILED/);

    await rm(outsideDir, { recursive: true, force: true });
  });

  it("throws when manifest uses .. traversal to escape", () => {
    const manifest = {
      staticAssets: "../../etc",
      compute: {
        default: {
          runtime: "NodeJs-24.x",
          directory: "compute/default",
          entrypoint: "index.js",
        },
      },
    };
    expect(() =>
      assertValidFilepaths(validateFilepaths(tmpDir, manifest), "[sveltekit]"),
    ).toThrow(/FILEPATH VALIDATION FAILED/);
  });
});

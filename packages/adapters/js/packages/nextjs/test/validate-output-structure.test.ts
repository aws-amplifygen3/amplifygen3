import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { validateOutputStructure } from "../src/adapter.js";

describe("validateOutputStructure", () => {
  let amplifyDir: string;

  beforeEach(async () => {
    amplifyDir = await fsp.mkdtemp(path.join(os.tmpdir(), "validate-output-"));
    fs.mkdirSync(path.join(amplifyDir, "static"));
    fs.writeFileSync(path.join(amplifyDir, "deployment-manifest.json"), "{}");
  });

  afterEach(async () => {
    await fsp.rm(amplifyDir, { recursive: true, force: true });
  });

  function manifestWith(
    compute: HostingManifest["compute"],
  ): Pick<HostingManifest, "compute" | "staticAssets"> {
    return { compute, staticAssets: "static" };
  }

  function writeEntrypoint(relPath: string): void {
    const abs = path.join(amplifyDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "");
  }

  it("passes when the declared entrypoint exists at the compute root", async () => {
    writeEntrypoint("compute/default/index.js");

    await expect(
      validateOutputStructure(
        amplifyDir,
        manifestWith({
          default: {
            runtime: "NodeJs-24.x",
            directory: "compute/default",
            entrypoint: "index.js",
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("passes a monorepo bundle that has the compute-root shim", async () => {
    writeEntrypoint("compute/default/apps/web/index.js");
    writeEntrypoint("compute/default/index.js");

    await expect(
      validateOutputStructure(
        amplifyDir,
        manifestWith({
          default: {
            runtime: "NodeJs-24.x",
            directory: "compute/default",
            entrypoint: "index.js",
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects a manifest whose entrypoint does not match the bundle layout", async () => {
    // The monorepo nesting bug: the bundle is nested under the package path
    // but the manifest names the compute root.
    writeEntrypoint("compute/default/apps/web/index.js");

    await expect(
      validateOutputStructure(
        amplifyDir,
        manifestWith({
          default: {
            runtime: "NodeJs-24.x",
            directory: "compute/default",
            entrypoint: "index.js",
          },
        }),
      ),
    ).rejects.toThrow(
      /entrypoint "index\.js" for compute "default" does not exist/,
    );
  });

  it("checks every managed compute, including middleware", async () => {
    writeEntrypoint("compute/default/index.js");
    fs.mkdirSync(path.join(amplifyDir, "compute", "middleware"));

    await expect(
      validateOutputStructure(
        amplifyDir,
        manifestWith({
          default: {
            runtime: "NodeJs-24.x",
            directory: "compute/default",
            entrypoint: "index.js",
          },
          middleware: {
            runtime: "NodeJs-24.x",
            directory: "compute/middleware",
            entrypoint: "index.js",
          },
        }),
      ),
    ).rejects.toThrow(/for compute "middleware" does not exist/);
  });

  it("skips customer-provided compute entries", async () => {
    writeEntrypoint("compute/default/index.js");

    await expect(
      validateOutputStructure(
        amplifyDir,
        manifestWith({
          default: {
            runtime: "NodeJs-24.x",
            directory: "compute/default",
            entrypoint: "index.js",
          },
          external: {
            type: "lambda",
            arn: "arn:aws:lambda:us-east-1:123:function:fn",
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("passes a compute-less static export manifest", async () => {
    await expect(
      validateOutputStructure(amplifyDir, manifestWith({})),
    ).resolves.toBeUndefined();
  });
});

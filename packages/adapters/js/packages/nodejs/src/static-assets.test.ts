import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertStaticAssetsPackageable,
  copyStaticAssets,
  StaticAssetsError,
} from "./static-assets.js";

const scratchDirs: string[] = [];

function makeProject(): string {
  const dir = realpathSync(
    mkdtempSync(path.join(tmpdir(), "static-assets-test-")),
  );
  scratchDirs.push(dir);
  mkdirSync(path.join(dir, "public"));
  return dir;
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("assertStaticAssetsPackageable", () => {
  it("rejects a static symlink whose target is inside the output directory", async () => {
    const projectRoot = makeProject();
    const outputDir = path.join(projectRoot, ".amplify");
    mkdirSync(outputDir);
    writeFileSync(path.join(outputDir, "asset.txt"), "from previous build\n");
    symlinkSync(
      path.join("..", ".amplify", "asset.txt"),
      path.join(projectRoot, "public", "link.txt"),
    );

    await expect(
      assertStaticAssetsPackageable(projectRoot, "public", outputDir),
    ).rejects.toThrow(StaticAssetsError);
    await expect(
      assertStaticAssetsPackageable(projectRoot, "public", outputDir),
    ).rejects.toThrow(/inside the output directory/);
  });

  it("accepts a static symlink to a file inside the project but outside the output directory", async () => {
    const projectRoot = makeProject();
    const outputDir = path.join(projectRoot, ".amplify");
    mkdirSync(path.join(projectRoot, "shared"));
    writeFileSync(path.join(projectRoot, "shared", "data.json"), "{}\n");
    symlinkSync(
      path.join("..", "shared", "data.json"),
      path.join(projectRoot, "public", "data.json"),
    );

    await expect(
      assertStaticAssetsPackageable(projectRoot, "public", outputDir),
    ).resolves.toBeUndefined();
  });
});

describe("copyStaticAssets", () => {
  it("reports a link into the output directory even after that directory is deleted", async () => {
    const projectRoot = makeProject();
    const outputDir = path.join(projectRoot, ".amplify");
    symlinkSync(
      path.join("..", ".amplify", "asset.txt"),
      path.join(projectRoot, "public", "link.txt"),
    );

    await expect(
      copyStaticAssets(
        path.join(projectRoot, "public"),
        path.join(projectRoot, ".amplify.staging", "public"),
        projectRoot,
        path.resolve(outputDir),
      ),
    ).rejects.toThrow(/inside the output directory/);
  });
});

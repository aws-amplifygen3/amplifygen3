import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtemp,
  writeFile,
  mkdir,
  rm,
  symlink,
  readlink,
  lstat,
  stat,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { reconstructPnpmSymlinks } from "../src/compute-generator.js";

/**
 * Tests for the pnpm compute-bundle fix.
 *
 * pnpm makes node_modules a symlink farm; the trace-driven copy in
 * assembleFromDistDir dereferences those links (fs.copyFile), landing the real
 * files under their `.pnpm` paths but never recreating the links — so
 * require('next') fails to resolve and the build dies at
 * assertServerClosurePresent. reconstructPnpmSymlinks rebuilds the link farm for
 * the copied closure by resolving each source link to its real `.pnpm` target
 * and re-pointing a fresh link at the bundle's collapsed store. These tests
 * model a source pnpm layout (single-package AND monorepo) plus the dereferenced
 * bundle the copy produces, then assert the links come back.
 */

// symlink `linkPath` -> `targetAbs`, computing the relative target the way pnpm
// (and node's realpath) would — correct for any `../` depth.
async function linkTo(linkPath: string, targetAbs: string): Promise<void> {
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(path.relative(path.dirname(linkPath), targetAbs), linkPath);
}

// Real package dir with a package.json (what fs.copyFile lands in the bundle).
async function realPkg(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "package.json"), "{}");
  return dir;
}

// Build a pnpm virtual store under `storeNm/.pnpm` with next (+ its styled-jsx
// dep as a store-internal link) and a scoped package.
async function makeStore(storeNm: string): Promise<void> {
  const pnpm = path.join(storeNm, ".pnpm");
  const nextReal = await realPkg(
    path.join(pnpm, "next@16.3.3", "node_modules", "next"),
  );
  const sjReal = await realPkg(
    path.join(pnpm, "styled-jsx@5.1.6", "node_modules", "styled-jsx"),
  );
  await realPkg(
    path.join(pnpm, "@scope+pkg@1.0.0", "node_modules", "@scope", "pkg"),
  );
  // store-internal dep link: next depends on styled-jsx
  await linkTo(path.join(path.dirname(nextReal), "styled-jsx"), sjReal);
}

// Top-level direct-dep links in a package's node_modules, pointing into the
// store at `storeNm` (which may sit above `pkgNm` in a monorepo).
async function makeTopLinks(pkgNm: string, storeNm: string): Promise<void> {
  const pnpm = path.join(storeNm, ".pnpm");
  await linkTo(
    path.join(pkgNm, "next"),
    path.join(pnpm, "next@16.3.3", "node_modules", "next"),
  );
  await linkTo(
    path.join(pkgNm, "@scope", "pkg"),
    path.join(pnpm, "@scope+pkg@1.0.0", "node_modules", "@scope", "pkg"),
  );
}

// The bundle node_modules the trace copy leaves behind: real files landed under
// their `.pnpm` paths (dereferenced), NO symlinks.
async function makeBundleCopiedReal(bundleNm: string): Promise<void> {
  const pnpm = path.join(bundleNm, ".pnpm");
  await realPkg(path.join(pnpm, "next@16.3.3", "node_modules", "next"));
  await realPkg(
    path.join(pnpm, "styled-jsx@5.1.6", "node_modules", "styled-jsx"),
  );
  await realPkg(
    path.join(pnpm, "@scope+pkg@1.0.0", "node_modules", "@scope", "pkg"),
  );
}

async function isSymlink(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isSymbolicLink();
  } catch {
    return false;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

describe("reconstructPnpmSymlinks", () => {
  let tmp: string;
  let bundleRoot: string;
  let bundleNm: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "pnpm-recon-"));
    bundleRoot = path.join(tmp, "bundle");
    bundleNm = path.join(bundleRoot, "node_modules");
    await mkdir(bundleNm, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  describe("single-package install (store under projectDir)", () => {
    let projectDir: string;
    let srcNm: string;

    beforeEach(async () => {
      projectDir = path.join(tmp, "app");
      srcNm = path.join(projectDir, "node_modules");
      await mkdir(srcNm, { recursive: true });
      await makeStore(srcNm);
      await makeTopLinks(srcNm, srcNm);
    });

    it("recreates the top-level direct-dep link so require('next') resolves", async () => {
      await makeBundleCopiedReal(bundleNm);
      await reconstructPnpmSymlinks(
        projectDir,
        projectDir,
        bundleNm,
        bundleRoot,
      );

      const nextLink = path.join(bundleNm, "next");
      expect(await isSymlink(nextLink)).toBe(true);
      expect(await readlink(nextLink)).toBe(
        ".pnpm/next@16.3.3/node_modules/next",
      );
      // resolves to the real copied package (stat follows the link)
      expect((await stat(path.join(nextLink, "package.json"))).isFile()).toBe(
        true,
      );
    });

    it("recreates per-package dependency links inside the store", async () => {
      await makeBundleCopiedReal(bundleNm);
      await reconstructPnpmSymlinks(
        projectDir,
        projectDir,
        bundleNm,
        bundleRoot,
      );

      const depLink = path.join(
        bundleNm,
        ".pnpm",
        "next@16.3.3",
        "node_modules",
        "styled-jsx",
      );
      expect(await isSymlink(depLink)).toBe(true);
      expect((await stat(path.join(depLink, "package.json"))).isFile()).toBe(
        true,
      );
    });

    it("recreates @scope/* links (recurses one level into scope dirs)", async () => {
      await makeBundleCopiedReal(bundleNm);
      await reconstructPnpmSymlinks(
        projectDir,
        projectDir,
        bundleNm,
        bundleRoot,
      );

      const scopeLink = path.join(bundleNm, "@scope", "pkg");
      expect(await isSymlink(scopeLink)).toBe(true);
      expect((await stat(path.join(scopeLink, "package.json"))).isFile()).toBe(
        true,
      );
    });

    it("skips links whose target was NOT copied into the bundle", async () => {
      // add a source dep the trace did not copy into the bundle
      await realPkg(
        path.join(srcNm, ".pnpm", "lodash@4.17.21", "node_modules", "lodash"),
      );
      await linkTo(
        path.join(srcNm, "lodash"),
        path.join(srcNm, ".pnpm", "lodash@4.17.21", "node_modules", "lodash"),
      );
      await makeBundleCopiedReal(bundleNm); // no lodash

      await reconstructPnpmSymlinks(
        projectDir,
        projectDir,
        bundleNm,
        bundleRoot,
      );

      expect(await isSymlink(path.join(bundleNm, "next"))).toBe(true);
      expect(await exists(path.join(bundleNm, "lodash"))).toBe(false);
    });

    it("does not clobber an entry already materialized in the bundle", async () => {
      await makeBundleCopiedReal(bundleNm);
      await mkdir(path.join(bundleNm, "next"), { recursive: true });
      await writeFile(path.join(bundleNm, "next", "MARKER"), "keep");

      await reconstructPnpmSymlinks(
        projectDir,
        projectDir,
        bundleNm,
        bundleRoot,
      );

      expect(await isSymlink(path.join(bundleNm, "next"))).toBe(false);
      expect(await exists(path.join(bundleNm, "next", "MARKER"))).toBe(true);
    });

    it("is a no-op when there is no .pnpm store (npm/yarn flat install)", async () => {
      // fresh flat layout, no .pnpm
      const flatProject = path.join(tmp, "flat");
      const flatNm = path.join(flatProject, "node_modules");
      await realPkg(path.join(flatNm, "next"));
      await mkdir(path.join(bundleNm, "next"), { recursive: true });

      await reconstructPnpmSymlinks(
        flatProject,
        flatProject,
        bundleNm,
        bundleRoot,
      );

      expect(await isSymlink(path.join(bundleNm, "next"))).toBe(false);
    });
  });

  describe("pnpm monorepo (store at the workspace root, project nested)", () => {
    let repoRoot: string;
    let projectDir: string;

    beforeEach(async () => {
      repoRoot = path.join(tmp, "repo");
      projectDir = path.join(repoRoot, "packages", "app");
      // virtual store at the WORKSPACE ROOT node_modules
      await mkdir(path.join(repoRoot, "node_modules"), { recursive: true });
      await makeStore(path.join(repoRoot, "node_modules"));
      // the package's own node_modules links UP to the root store
      await makeTopLinks(
        path.join(projectDir, "node_modules"),
        path.join(repoRoot, "node_modules"),
      );
    });

    it("finds the root store and rebuilds the top-level link (regression: was a no-op)", async () => {
      await makeBundleCopiedReal(bundleNm);
      await reconstructPnpmSymlinks(projectDir, repoRoot, bundleNm, bundleRoot);

      const nextLink = path.join(bundleNm, "next");
      expect(await isSymlink(nextLink)).toBe(true);
      // re-pointed at the bundle's collapsed store, NOT the source's ../../../ target
      expect(await readlink(nextLink)).toBe(
        ".pnpm/next@16.3.3/node_modules/next",
      );
      expect((await stat(path.join(nextLink, "package.json"))).isFile()).toBe(
        true,
      );
    });

    it("rebuilds store-internal dep links in the monorepo layout too", async () => {
      await makeBundleCopiedReal(bundleNm);
      await reconstructPnpmSymlinks(projectDir, repoRoot, bundleNm, bundleRoot);

      const depLink = path.join(
        bundleNm,
        ".pnpm",
        "next@16.3.3",
        "node_modules",
        "styled-jsx",
      );
      expect(await isSymlink(depLink)).toBe(true);
      expect((await stat(path.join(depLink, "package.json"))).isFile()).toBe(
        true,
      );
    });

    it("skips a workspace-package link that resolves OUTSIDE the pnpm store", async () => {
      // a linked workspace package: node_modules/@myorg/shared -> ../../shared
      const shared = await realPkg(path.join(repoRoot, "packages", "shared"));
      await linkTo(
        path.join(projectDir, "node_modules", "@myorg", "shared"),
        shared,
      );
      await makeBundleCopiedReal(bundleNm);

      await reconstructPnpmSymlinks(projectDir, repoRoot, bundleNm, bundleRoot);

      // next (in the store) is linked; the non-store workspace link is refused
      expect(await isSymlink(path.join(bundleNm, "next"))).toBe(true);
      expect(await exists(path.join(bundleNm, "@myorg", "shared"))).toBe(false);
    });
  });
});

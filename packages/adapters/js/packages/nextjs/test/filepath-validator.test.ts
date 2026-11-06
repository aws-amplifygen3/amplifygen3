import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, mkdir, rm, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  validateFilepaths,
  assertValidFilepaths,
  scanSourceForExternalSymlinks,
  assertRealPathInsideRoot,
} from "../src/filepath-validator.js";

describe("nextjs adapter filepath validation", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "nextjs-filepath-"));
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

  it("passes for a valid nextjs output structure", () => {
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

  it("throws when manifest declares an absolute directory", () => {
    const manifest = {
      staticAssets: "static",
      compute: {
        default: {
          runtime: "NodeJs-24.x",
          directory: "/etc/compute",
          entrypoint: "index.js",
        },
      },
    };
    expect(() =>
      assertValidFilepaths(validateFilepaths(tmpDir, manifest), "[nextjs]"),
    ).toThrow(/FILEPATH VALIDATION FAILED/);
  });

  it("throws when a symlink points outside the output dir", async () => {
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "nextjs-outside-"));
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
      assertValidFilepaths(validateFilepaths(tmpDir, manifest), "[nextjs]"),
    ).toThrow(/FILEPATH VALIDATION FAILED/);

    await rm(outsideDir, { recursive: true, force: true });
  });

  it("detects a symlink escaping the repo nested inside an in-repo symlinked dir", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "nextjs-src-"));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "nextjs-outside-"));
    await writeFile(path.join(outsideDir, "secret.txt"), "leaked");

    const publicDir = path.join(projectRoot, "public");
    const realSubdir = path.join(projectRoot, "assets");
    await mkdir(publicDir, { recursive: true });
    await mkdir(realSubdir, { recursive: true });

    // public/linked -> in-repo dir (its own target is fine), but that dir holds
    // a symlink escaping the repo. A dereferencing copy would inline the secret.
    await symlink(realSubdir, path.join(publicDir, "linked"));
    await symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(realSubdir, "escape.txt"),
    );

    const result = scanSourceForExternalSymlinks(projectRoot, [publicDir]);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].reason).toMatch(/resolves outside the project/);

    await rm(projectRoot, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("detects a source directory that is itself a symlink escaping the repo", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "nextjs-src-"));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "nextjs-outside-"));
    await writeFile(path.join(outsideDir, "secret.txt"), "leaked");

    // public/ is itself a symlink to an external directory. A dereferencing
    // copy would inline the whole external tree; resolving-then-walking would
    // treat it as in-repo and miss the top-level escape.
    const publicDir = path.join(projectRoot, "public");
    await symlink(outsideDir, publicDir);

    const result = scanSourceForExternalSymlinks(projectRoot, [publicDir]);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].reason).toMatch(
      /source directory resolves outside the project root/,
    );

    await rm(projectRoot, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("flags a cyclic in-repo symlink instead of looping (fs.cp would ELOOP)", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "nextjs-cycle-"));
    const publicDir = path.join(projectRoot, "public");
    const sub = path.join(publicDir, "sub");
    await mkdir(sub, { recursive: true });
    await writeFile(path.join(publicDir, "ok.txt"), "fine");
    // public/sub/loop -> public : an ancestor cycle. The scan must terminate
    // (not hang) AND flag it, because fs.cp({ dereference: true }) follows the
    // loop until Node throws ELOOP.
    await symlink(publicDir, path.join(sub, "loop"));

    const result = scanSourceForExternalSymlinks(projectRoot, [publicDir]);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].reason).toMatch(/directory cycle/);

    await rm(projectRoot, { recursive: true, force: true });
  });

  it("flags a mutual (sibling) symlink cycle that ancestor-only detection would miss", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "nextjs-cycle2-"));
    const publicDir = path.join(projectRoot, "public");
    const a = path.join(publicDir, "a");
    const b = path.join(publicDir, "b");
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    // public/a/toB -> public/b and public/b/toA -> public/a : neither link's
    // target is its own ancestor, but together they form a cycle fs.cp cannot
    // terminate. At least one back-edge must be flagged.
    await symlink(b, path.join(a, "toB"));
    await symlink(a, path.join(b, "toA"));

    const result = scanSourceForExternalSymlinks(projectRoot, [publicDir]);
    expect(result.violations.length).toBeGreaterThanOrEqual(1);
    expect(
      result.violations.some((v) => /directory cycle/.test(v.reason)),
    ).toBe(true);

    await rm(projectRoot, { recursive: true, force: true });
  });

  it("does not flag a shared in-repo directory reached by two symlinks (no cycle)", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "nextjs-shared-"));
    const publicDir = path.join(projectRoot, "public");
    const shared = path.join(projectRoot, "shared");
    await mkdir(publicDir, { recursive: true });
    await mkdir(shared, { recursive: true });
    await writeFile(path.join(shared, "asset.txt"), "ok");
    // Two links to the same in-repo dir is a DAG, not a cycle — fs.cp copies it
    // twice without looping, so it must not be flagged.
    await symlink(shared, path.join(publicDir, "one"));
    await symlink(shared, path.join(publicDir, "two"));

    const result = scanSourceForExternalSymlinks(projectRoot, [publicDir]);
    expect(result.violations).toHaveLength(0);

    await rm(projectRoot, { recursive: true, force: true });
  });

  it("does not flag an escaping directory symlink when directory symlinks are not followed", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "nextjs-dist-"));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "nextjs-hoist-"));
    await mkdir(path.join(outsideDir, "next", "dist"), { recursive: true });
    await writeFile(path.join(outsideDir, "next", "dist", "index.js"), "// x");

    // Mimic Turbopack's .next/node_modules/<hash> -> hoisted package dir, which
    // resolves OUTSIDE the project in a monorepo. compute-generator.copyDir
    // skips directory symlinks, so it never copies this — flagging it would be
    // a false positive.
    const distDir = path.join(projectRoot, ".next");
    const distNodeModules = path.join(distDir, "node_modules");
    await mkdir(distNodeModules, { recursive: true });
    await symlink(
      path.join(outsideDir, "next"),
      path.join(distNodeModules, "next-abc123"),
    );

    const result = scanSourceForExternalSymlinks(projectRoot, [
      { dir: distDir, followDirectorySymlinks: false },
    ]);
    expect(result.violations).toHaveLength(0);

    await rm(projectRoot, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("still flags an escaping FILE symlink even when directory symlinks are not followed", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "nextjs-dist-"));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "nextjs-secret-"));
    await writeFile(path.join(outsideDir, "secret.txt"), "leaked");

    // A file symlink escaping the project IS dereferenced by copyDir
    // (copyFile), so it must still be caught even with directory symlinks off.
    const distDir = path.join(projectRoot, ".next");
    await mkdir(distDir, { recursive: true });
    await symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(distDir, "leak.txt"),
    );

    const result = scanSourceForExternalSymlinks(projectRoot, [
      { dir: distDir, followDirectorySymlinks: false },
    ]);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].reason).toMatch(/resolves outside/);

    await rm(projectRoot, { recursive: true, force: true });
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
      assertValidFilepaths(validateFilepaths(tmpDir, manifest), "[nextjs]"),
    ).toThrow(/FILEPATH VALIDATION FAILED/);
  });
});

describe("assertRealPathInsideRoot (copy-site containment)", () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(path.join(os.tmpdir(), "arpir-repo-"));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it("passes for a file inside the repo root", async () => {
    const f = path.join(repoRoot, "node_modules", "pkg", "index.js");
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, "// ok");

    expect(() =>
      assertRealPathInsideRoot(repoRoot, f, "test file"),
    ).not.toThrow();
  });

  it("throws for a file whose real path escapes the repo root", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "arpir-out-"));
    const secret = path.join(outside, "secret.js");
    await writeFile(secret, "leaked");
    // symlink inside repo -> external file; realpath escapes.
    const link = path.join(repoRoot, "link.js");
    await symlink(secret, link);

    expect(() => assertRealPathInsideRoot(repoRoot, link, "test file")).toThrow(
      /resolves outside the repo/,
    );

    await rm(outside, { recursive: true, force: true });
  });

  it("FAILS CLOSED (throws) when the repo root cannot be resolved", async () => {
    // A file that IS inside a (now-removed) repo root. If the guard resolved
    // repoRoot in the same try-catch as srcFile, an unresolvable repoRoot would
    // silently pass — disabling containment for the whole build. It must throw.
    const missingRoot = path.join(repoRoot, "gone");

    expect(() =>
      assertRealPathInsideRoot(
        missingRoot,
        path.join(missingRoot, "whatever.js"),
        "test file",
      ),
    ).toThrow(/cannot resolve repo root/);
  });

  it("returns without throwing when only the SOURCE is unresolvable", async () => {
    // A dangling path under a valid repo root: fs.copyFile would fail on it
    // anyway, so the guard defers to the caller's existence check rather than
    // hard-failing the build.
    const missingSrc = path.join(repoRoot, "does-not-exist.js");

    expect(() =>
      assertRealPathInsideRoot(repoRoot, missingSrc, "test file"),
    ).not.toThrow();
  });
});

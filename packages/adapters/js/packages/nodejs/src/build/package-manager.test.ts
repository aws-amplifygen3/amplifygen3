import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, afterEach } from "vitest";

import { detectPackageManager, runScriptArgs } from "./package-manager.js";

const temps: string[] = [];

function makeTmpRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pkg-mgr-test-"));
  temps.push(root);
  return root;
}

afterEach(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
  temps.length = 0;
});

describe("detectPackageManager", () => {
  // (a) each lockfile alone in projectRoot
  it("returns pnpm when pnpm-lock.yaml is in projectRoot", () => {
    const root = makeTmpRoot();
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    expect(detectPackageManager(root)).toBe("pnpm");
  });

  it("returns yarn when yarn.lock is in projectRoot", () => {
    const root = makeTmpRoot();
    writeFileSync(join(root, "yarn.lock"), "");
    expect(detectPackageManager(root)).toBe("yarn");
  });

  it("returns bun when bun.lockb is in projectRoot", () => {
    const root = makeTmpRoot();
    writeFileSync(join(root, "bun.lockb"), "");
    expect(detectPackageManager(root)).toBe("bun");
  });

  it("returns bun when bun.lock is in projectRoot", () => {
    const root = makeTmpRoot();
    writeFileSync(join(root, "bun.lock"), "");
    expect(detectPackageManager(root)).toBe("bun");
  });

  it("returns npm when package-lock.json is in projectRoot", () => {
    const root = makeTmpRoot();
    writeFileSync(join(root, "package-lock.json"), "");
    expect(detectPackageManager(root)).toBe("npm");
  });

  // (b) no lockfile anywhere → npm default
  it("returns npm when no lockfile exists anywhere in the tree", () => {
    const root = makeTmpRoot();
    const nested = join(root, "apps", "web");
    mkdirSync(nested, { recursive: true });
    // The walk will go up from `nested` through `root` to `/tmp/...`
    // and find nothing — bounded by filesystem root.
    expect(detectPackageManager(nested)).toBe("npm");
  });

  // (c) precedence within one directory: pnpm-lock.yaml beats yarn.lock
  it("returns pnpm when both pnpm-lock.yaml and yarn.lock exist in same directory", () => {
    const root = makeTmpRoot();
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    writeFileSync(join(root, "yarn.lock"), "");
    expect(detectPackageManager(root)).toBe("pnpm");
  });

  // (d) lockfile two directories above projectRoot returns that manager
  it("returns pnpm when pnpm-lock.yaml is two levels above projectRoot", () => {
    const root = makeTmpRoot();
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    const deep = join(root, "apps", "web");
    mkdirSync(deep, { recursive: true });
    expect(detectPackageManager(deep)).toBe("pnpm");
  });

  // (e) nearest directory wins: nearer yarn.lock beats ancestor pnpm-lock.yaml
  it("returns yarn when yarn.lock is in projectRoot and pnpm-lock.yaml is at ancestor", () => {
    const root = makeTmpRoot();
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    const child = join(root, "apps", "web");
    mkdirSync(child, { recursive: true });
    writeFileSync(join(child, "yarn.lock"), "");
    expect(detectPackageManager(child)).toBe("yarn");
  });
});

describe("runScriptArgs", () => {
  it('returns ["run", "build"] for npm', () => {
    expect(runScriptArgs("npm")).toEqual(["run", "build"]);
  });

  it('returns ["run", "build"] for pnpm', () => {
    expect(runScriptArgs("pnpm")).toEqual(["run", "build"]);
  });

  it('returns ["run", "build"] for yarn', () => {
    expect(runScriptArgs("yarn")).toEqual(["run", "build"]);
  });

  it('returns ["run", "build"] for bun', () => {
    expect(runScriptArgs("bun")).toEqual(["run", "build"]);
  });
});

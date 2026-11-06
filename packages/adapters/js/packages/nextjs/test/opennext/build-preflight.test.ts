import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNextjsApp,
  copyTreeByEntry,
  initOutputDir,
} from "../../src/opennext/preflight.js";

describe("assertNextjsApp", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-app-check-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("accepts a Next.js app that has no next.config file", () => {
    // Next treats next.config.* as optional; the check must not require it.
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { next: "16.1.7" } }),
    );
    expect(() => assertNextjsApp(dir)).not.toThrow();
  });

  it("accepts next as a devDependency", () => {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ devDependencies: { next: "15.5.0" } }),
    );
    expect(() => assertNextjsApp(dir)).not.toThrow();
  });

  it("rejects a directory without package.json", () => {
    expect(() => assertNextjsApp(dir)).toThrow(/is not a Next\.js app/);
  });

  it("rejects a package that does not depend on next", () => {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { express: "5.0.0" } }),
    );
    expect(() => assertNextjsApp(dir)).toThrow(/is not a Next\.js app/);
  });

  it("accepts next hoisted to a parent node_modules", () => {
    // Workspace app: no next.config, no own dependency, next resolves upward.
    const app = path.join(dir, "apps", "web");
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(
      path.join(app, "package.json"),
      JSON.stringify({ name: "web" }),
    );
    const hoisted = path.join(dir, "node_modules", "next");
    fs.mkdirSync(hoisted, { recursive: true });
    fs.writeFileSync(
      path.join(hoisted, "package.json"),
      JSON.stringify({ name: "next", version: "15.0.0" }),
    );
    expect(() => assertNextjsApp(app)).not.toThrow();
  });
});

describe("initOutputDir", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-init-out-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function layout() {
    const tempBuildDir = path.join(root, "tmp");
    fs.mkdirSync(path.join(tempBuildDir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(tempBuildDir, "open-next.config.mjs"), "x");
    fs.writeFileSync(path.join(tempBuildDir, "nested", "a.js"), "a");
    const outputDir = path.join(root, ".open-next");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "stale"), "old");
    return {
      outputDir,
      buildDir: path.join(outputDir, ".build"),
      tempBuildDir,
    };
  }

  it("recreates the output directory from the temp build directory", () => {
    const opts = layout();
    initOutputDir(opts);
    expect(fs.existsSync(path.join(opts.outputDir, "stale"))).toBe(false);
    expect(
      fs.readFileSync(path.join(opts.buildDir, "nested", "a.js"), "utf-8"),
    ).toBe("a");
  });

  it("recreates symlinks and empty directories in the per-entry fallback", () => {
    const opts = layout();
    fs.mkdirSync(path.join(opts.tempBuildDir, "empty"));
    fs.symlinkSync("nested/a.js", path.join(opts.tempBuildDir, "link.js"));
    copyTreeByEntry(opts.tempBuildDir, opts.buildDir);
    expect(
      fs.lstatSync(path.join(opts.buildDir, "link.js")).isSymbolicLink(),
    ).toBe(true);
    expect(fs.readlinkSync(path.join(opts.buildDir, "link.js"))).toBe(
      "nested/a.js",
    );
    expect(fs.statSync(path.join(opts.buildDir, "empty")).isDirectory()).toBe(
      true,
    );
    expect(
      fs.readFileSync(path.join(opts.buildDir, "nested", "a.js"), "utf-8"),
    ).toBe("a");
  });

  it("replaces whatever a partial copy left at a symlink's path", () => {
    const opts = layout();
    fs.symlinkSync("nested/a.js", path.join(opts.tempBuildDir, "link.js"));
    fs.mkdirSync(opts.buildDir, { recursive: true });
    // cpSync dereferences links, so the leftover is a regular file.
    fs.writeFileSync(path.join(opts.buildDir, "link.js"), "a");
    copyTreeByEntry(opts.tempBuildDir, opts.buildDir);
    expect(
      fs.lstatSync(path.join(opts.buildDir, "link.js")).isSymbolicLink(),
    ).toBe(true);
  });

  it("names the file that could not be copied", () => {
    if (process.getuid?.() === 0) return; // root ignores file modes
    const opts = layout();
    fs.chmodSync(path.join(opts.tempBuildDir, "nested", "a.js"), 0o000);
    try {
      expect(() => initOutputDir(opts)).toThrow(
        new RegExp(
          `Could not copy .*nested[/\\\\]a\\.js to .*\\.build[/\\\\]nested[/\\\\]a\\.js: EACCES`,
        ),
      );
    } finally {
      fs.chmodSync(path.join(opts.tempBuildDir, "nested", "a.js"), 0o644);
    }
  });
});

describe("assertNextjsApp (monorepo)", () => {
  it("accepts an app whose package.json lives above it when a next.config is present", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-mono-"));
    try {
      const app = path.join(root, "apps", "web");
      fs.mkdirSync(app, { recursive: true });
      fs.writeFileSync(path.join(app, "next.config.ts"), "export default {};");
      expect(() =>
        assertNextjsApp(app, path.join(root, "package.json")),
      ).not.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

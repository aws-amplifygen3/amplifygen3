import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { WorkloadConfigurationError } from "./classify.js";
import { assertOutputNotDestructive } from "./output-safety.js";

let projectRoot: string;
let outsideRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "amplify-output-safety-"));
  outsideRoot = mkdtempSync(join(tmpdir(), "amplify-output-safety-outside-"));
  writeFileSync(join(projectRoot, "server.js"), "", "utf8");
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(outsideRoot, { recursive: true, force: true });
});

function check(overrides: {
  outputDir: string;
  entrypoints?: readonly string[];
  staticAssetsDir?: string;
}): void {
  assertOutputNotDestructive({
    projectRoot,
    entrypoints: ["server.js"],
    ...overrides,
  });
}

describe("assertOutputNotDestructive", () => {
  it("rejects an output directory that is the project root itself", () => {
    expect(() => check({ outputDir: projectRoot })).toThrow(
      WorkloadConfigurationError,
    );
  });

  it("rejects an output directory that contains the project root", () => {
    expect(() => check({ outputDir: join(projectRoot, "..") })).toThrow(
      WorkloadConfigurationError,
    );
  });

  it("rejects an output directory holding the server entrypoint", () => {
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src", "server.js"), "", "utf8");

    expect(() =>
      check({
        outputDir: join(projectRoot, "src"),
        entrypoints: ["src/server.js"],
      }),
    ).toThrow(/contains server entrypoint/);
  });

  it("rejects every entrypoint, not only the first", () => {
    mkdirSync(join(projectRoot, "out"), { recursive: true });
    writeFileSync(join(projectRoot, "out", "second.js"), "", "utf8");

    expect(() =>
      check({
        outputDir: join(projectRoot, "out"),
        entrypoints: ["server.js", "out/second.js"],
      }),
    ).toThrow(/out\/second\.js/);
  });

  it("rejects a static directory inside the output directory", () => {
    expect(() =>
      check({
        outputDir: join(projectRoot, ".amplify"),
        staticAssetsDir: ".amplify/static",
      }),
    ).toThrow(/inside the output directory/);
  });

  it("rejects an output directory inside the static source", () => {
    expect(() =>
      check({
        outputDir: join(projectRoot, "public", ".amplify"),
        staticAssetsDir: "public",
      }),
    ).toThrow(/contains the output directory/);
  });

  it("accepts a dedicated artifact directory inside the project", () => {
    expect(() =>
      check({ outputDir: join(projectRoot, ".amplify") }),
    ).not.toThrow();
  });

  // The CLI additionally requires the output to sit inside the project, because
  // `deploy.output_directory` is project-relative policy. A programmatic caller
  // legitimately packages a read-only source tree elsewhere, and the e2e suite
  // depends on exactly that to keep checked-in fixtures clean.
  it("accepts an output directory outside the project root", () => {
    expect(() =>
      check({ outputDir: join(outsideRoot, "artifact") }),
    ).not.toThrow();
  });

  it("treats the empty static sentinel as no static declaration", () => {
    expect(() =>
      check({ outputDir: join(projectRoot, ".amplify"), staticAssetsDir: "" }),
    ).not.toThrow();
  });

  // resolveRealPath must canonicalize both sides: a home directory is commonly
  // reached through a symlink, so a symlinked spelling of the project root
  // would otherwise compare as unrelated and let the deletion through.
  it("rejects a symlinked spelling of the project root", () => {
    const link = join(outsideRoot, "link-to-project");
    symlinkSync(projectRoot, link);

    expect(() => check({ outputDir: link })).toThrow(
      WorkloadConfigurationError,
    );
  });
});

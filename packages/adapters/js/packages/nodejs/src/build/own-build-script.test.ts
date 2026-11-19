import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { invokedFromOwnBuildScript } from "./run-project-build.js";

function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "adapter-nodejs-own-build-"));
  writeFileSync(path.join(root, "package.json"), "{}");
  return root;
}

describe("invokedFromOwnBuildScript", () => {
  it("is true when this project's build script started the adapter", () => {
    const root = project();
    const env = {
      npm_lifecycle_event: "build",
      npm_package_json: path.join(root, "package.json"),
    };
    expect(invokedFromOwnBuildScript(root, env)).toBe(true);
  });

  it("is false when another package's build script started it", () => {
    const root = project();
    const other = project();
    mkdirSync(path.join(other, "sub"));
    const env = {
      npm_lifecycle_event: "build",
      npm_package_json: path.join(other, "package.json"),
    };
    expect(invokedFromOwnBuildScript(root, env)).toBe(false);
  });

  it("is false for any other script of this project", () => {
    const root = project();
    const env = {
      npm_lifecycle_event: "package",
      npm_package_json: path.join(root, "package.json"),
    };
    expect(invokedFromOwnBuildScript(root, env)).toBe(false);
  });

  it("is false outside a package-manager script", () => {
    expect(invokedFromOwnBuildScript(project(), {})).toBe(false);
  });
});

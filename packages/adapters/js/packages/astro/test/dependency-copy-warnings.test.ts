import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { ComputeGenerator } from "../src/adapter/compute_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";

/**
 * Copying the server's node_modules warned for every package it could not resolve:
 * 273 lines for an Astro 7 app using unstorage and @supabase/server, nearly all of
 * them other platforms' native bindings, optional peers, and text the import scan
 * mistook for a specifier. The handful that matter — a required dependency that is
 * really missing — were lost among them.
 *
 * Optional now means what the DECLARING package says: `optionalDependencies`, or a
 * peer marked optional in `peerDependenciesMeta`. Those are summarized in one line;
 * a missing required package still warns, once.
 */

const RESOLVE_WARNING = /Could not resolve package "([^"]+)"/;

function buildOutput(): AstroBuildOutput {
  return {
    buildMode: "server",
    staticOutput: false,
    pages: {},
    ssrRoutes: {
      "/": { path: "/", isDynamic: false, entrypoint: "entry.mjs" },
    },
    staticAssets: [],
    clientScripts: [],
    astroVersion: "7.4.4",
    trailingSlash: "ignore",
    basePath: "",
  } as AstroBuildOutput;
}

async function writePackage(
  dir: string,
  manifest: Record<string, unknown>,
  source = "export default {};\n",
): Promise<void> {
  await fs.outputJson(path.join(dir, "package.json"), {
    version: "1.0.0",
    main: "index.js",
    ...manifest,
  });
  await fs.outputFile(path.join(dir, "index.js"), source);
}

let appRoot: string;
let computeDir: string;
let warnings: string[];
let logs: string[];

beforeAll(async () => {
  appRoot = await fs.mkdtemp(path.join(os.tmpdir(), "astro-dep-warnings-"));
  const nm = path.join(appRoot, "node_modules");

  await fs.outputJson(path.join(appRoot, "package.json"), {
    name: "app",
    private: true,
    type: "module",
  });
  await fs.outputFile(
    path.join(appRoot, "dist", "server", "entry.mjs"),
    [
      'import a from "lib-a";',
      'import c from "lib-c";',
      'import gone from "required-but-missing";',
      "export const handler = () => new Response(String(a) + String(c) + String(gone));",
      "",
    ].join("\n"),
  );

  // pnpm layout: lib-a's real directory sits under .pnpm, beside its own
  // dependency lib-nested, which is NOT hoisted into the app's node_modules.
  const pnpmDir = path.join(nm, ".pnpm", "lib-a@1.0.0", "node_modules");
  await writePackage(
    path.join(pnpmDir, "lib-a"),
    {
      name: "lib-a",
      dependencies: {
        "lib-nested": "*",
        "required-but-missing": "*",
        "both-listed": "*",
        // Not resolvable from lib-a, but lib-c (reached later) has it beside it.
        "shared-required": "*",
      },
      optionalDependencies: {
        "both-listed": "*",
        "native-other-os": "*",
        "shared-optional": "*",
      },
      peerDependencies: { "peer-optional": "*", "peer-required": "*" },
      peerDependenciesMeta: { "peer-optional": { optional: true } },
    },
    // A dynamic import of a driver nothing installed: found by the second scan.
    'export default {}; export const load = () => import("unused-driver");\n',
  );
  await writePackage(path.join(pnpmDir, "lib-nested"), { name: "lib-nested" });
  await fs.ensureSymlink(path.join(pnpmDir, "lib-a"), path.join(nm, "lib-a"));

  // A second declarer whose pnpm directory DOES hold the two shared packages.
  const pnpmDirC = path.join(nm, ".pnpm", "lib-c@1.0.0", "node_modules");
  await writePackage(path.join(pnpmDirC, "lib-c"), {
    name: "lib-c",
    dependencies: { "shared-required": "*" },
    optionalDependencies: { "shared-optional": "*" },
  });
  await writePackage(path.join(pnpmDirC, "shared-required"), {
    name: "shared-required",
  });
  await writePackage(path.join(pnpmDirC, "shared-optional"), {
    name: "shared-optional",
  });
  await fs.ensureSymlink(path.join(pnpmDirC, "lib-c"), path.join(nm, "lib-c"));

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const outputDir = path.join(appRoot, ".amplify");
    await new ComputeGenerator(appRoot, outputDir, "default").generateCompute(
      buildOutput(),
    );
    computeDir = path.join(outputDir, "compute", "default");
  } finally {
    warnings = warn.mock.calls.map((c) => String(c[0]));
    logs = log.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    log.mockRestore();
  }
});

afterAll(async () => {
  await fs.remove(appRoot);
});

function warnedPackages(): string[] {
  return warnings
    .map((w) => RESOLVE_WARNING.exec(w)?.[1])
    .filter((p): p is string => p !== undefined)
    .sort();
}

describe("missing dependencies while copying node_modules", () => {
  it("warns only for required packages: a server import, a dependency, a required peer", () => {
    expect(warnedPackages()).toEqual(["peer-required", "required-but-missing"]);
  });

  it("warns once for a package reached more than once", () => {
    // required-but-missing is imported by the server AND listed by lib-a.
    expect(
      warnedPackages().filter((p) => p === "required-but-missing"),
    ).toHaveLength(1);
  });

  it("stays quiet about optional dependencies, optional peers, and scan-only imports", () => {
    for (const pkg of [
      "native-other-os",
      "both-listed",
      "peer-optional",
      "unused-driver",
    ]) {
      expect(warnedPackages(), pkg).not.toContain(pkg);
    }
  });

  it("summarizes the skipped optional packages in one line", () => {
    const summary = logs.filter((l) => /Skipped \d+ optional package/.test(l));
    expect(summary).toHaveLength(1);
    expect(summary[0]).toContain("Skipped 4 optional package(s)");
  });

  it("resolves a dependency beside its declaring package, as pnpm lays it out", async () => {
    expect(
      await fs.pathExists(path.join(computeDir, "node_modules", "lib-nested")),
    ).toBe(true);
    expect(warnedPackages()).not.toContain("lib-nested");
  });

  it("neither warns about nor counts a package another declarer bundled", async () => {
    // lib-a reaches both shared packages first and cannot resolve them; lib-c
    // then copies them from its own pnpm directory. They were bundled, so they
    // are not missing (no warning) and not skipped (not in the summary count,
    // which stays at the 4 genuinely absent optional packages).
    for (const pkg of ["shared-required", "shared-optional"]) {
      expect(
        await fs.pathExists(path.join(computeDir, "node_modules", pkg)),
        pkg,
      ).toBe(true);
      expect(warnedPackages(), pkg).not.toContain(pkg);
    }
    expect(logs.join("\n")).toContain("Skipped 4 optional package(s)");
  });

  it("still copies the package the server imports", async () => {
    expect(
      await fs.pathExists(
        path.join(computeDir, "node_modules", "lib-a", "package.json"),
      ),
    ).toBe(true);
  });
});

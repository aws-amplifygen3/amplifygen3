import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { ComputeGenerator } from "../src/adapter/compute_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";

/**
 * The server's node_modules come from a file trace of the server output. What
 * the trace resolves is copied; a bare import it cannot resolve is a package
 * that will be missing at init and warns once. A package's declared
 * dependencies that nothing imports are neither copied nor warned about: that
 * tree is routinely build tooling and other platforms' bindings (273 warnings
 * for an Astro 7 app using unstorage and @supabase/server under the old
 * declared-tree copy, burying the one import that mattered).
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
  // A second server chunk imports the missing package too: one warning,
  // however many files import it.
  await fs.outputFile(
    path.join(appRoot, "dist", "server", "chunks", "page.mjs"),
    'import gone from "required-but-missing";\nexport const page = () => gone;\n',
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
    // Imports its pnpm-sibling dependency; dynamically loads a driver nothing
    // installed, by a literal name the trace resolves and reports missing only
    // if the app declared it (it did not).
    // Also imports required-but-missing, the third file to do so.
    'import "lib-nested"; import "required-but-missing"; export default {}; export const load = () => import("unused-driver");\n',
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

describe("server dependencies from a file trace", () => {
  it("warns for a server import that is not installed", () => {
    expect(warnedPackages()).toEqual(["required-but-missing"]);
  });

  it("warns once for a package imported from three files (two server chunks and lib-a)", () => {
    expect(
      warnedPackages().filter((p) => p === "required-but-missing"),
    ).toHaveLength(1);
  });

  it("stays quiet about declared dependencies nothing imports, optional or not", () => {
    // lib-a declares all of these; its code imports none of them.
    for (const pkg of [
      "peer-required",
      "peer-optional",
      "native-other-os",
      "both-listed",
      "shared-required",
      "shared-optional",
      "unused-driver",
    ]) {
      expect(warnedPackages(), pkg).not.toContain(pkg);
    }
  });

  it("does not copy declared dependencies nothing imports", async () => {
    for (const pkg of ["shared-required", "shared-optional", "peer-required"]) {
      expect(
        await fs.pathExists(path.join(computeDir, "node_modules", pkg)),
        pkg,
      ).toBe(false);
    }
  });

  it("resolves an imported dependency beside its declaring package, as pnpm lays it out", async () => {
    expect(
      await fs.pathExists(path.join(computeDir, "node_modules", "lib-nested")),
    ).toBe(true);
    expect(warnedPackages()).not.toContain("lib-nested");
  });

  it("still copies the package the server imports", async () => {
    expect(
      await fs.pathExists(
        path.join(computeDir, "node_modules", "lib-a", "package.json"),
      ),
    ).toBe(true);
    expect(
      await fs.pathExists(
        path.join(computeDir, "node_modules", "lib-c", "package.json"),
      ),
    ).toBe(true);
  });
});

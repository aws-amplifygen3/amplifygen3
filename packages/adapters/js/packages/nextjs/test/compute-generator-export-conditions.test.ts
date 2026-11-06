import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { generateCompute } from "../src/compute-generator.js";
import type { BuildContext } from "../src/types.js";

vi.mock("@aws-amplifygen3/nodejs-server-runtime/builder", () => ({
  bundleProxyEntrypoint: vi.fn(async ({ outfile }: { outfile: string }) => {
    fs.mkdirSync(path.dirname(outfile), { recursive: true });
    fs.writeFileSync(outfile, "// mocked proxy entrypoint\n");
  }),
}));

/**
 * Wiring for the export-condition check: the detection rules are covered in
 * external-conditions.test.ts, so what matters here is that assembly feeds it
 * every manifest it copied, reads the declared conditions from the environment,
 * and runs only AFTER the copy — a check that ran mid-copy would report a branch
 * that was about to be written.
 */
describe("generateCompute (untraced export conditions)", () => {
  let tempDir: string;
  let projectDir: string;
  let distDir: string;
  let amplifyDir: string;
  let warnings: string[];
  let originalConditions: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "compute-gen-export-conditions-"),
    );
    projectDir = path.join(tempDir, "project");
    distDir = path.join(projectDir, ".next");
    amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.mkdir(amplifyDir, { recursive: true });
    warnings = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    originalConditions = process.env.AMPLIFY_RUNTIME_CONDITIONS;
    process.env.AMPLIFY_RUNTIME_CONDITIONS = "aws-runtime";
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalConditions === undefined) {
      delete process.env.AMPLIFY_RUNTIME_CONDITIONS;
    } else {
      process.env.AMPLIFY_RUNTIME_CONDITIONS = originalConditions;
    }
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  function makeCtx(): BuildContext {
    return {
      routing: {
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc: {
          header: "RSC",
          varyHeader: "RSC",
          contentTypeHeader: "text/x-component",
          prefetchHeader: "Next-Router-Prefetch",
          suffixes: {
            static: ".rsc",
            dynamic: ".rsc",
            prefetch: ".prefetch.rsc",
          },
        },
      },
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
        middleware: undefined,
      },
      projectDir,
      repoRoot: tempDir,
      distDir,
      config: {},
      nextVersion: "16.3.0",
      buildId: "test-build",
    };
  }

  /**
   * Installs a package whose `exports` gate the real implementation behind a
   * custom condition, and traces the branch nft resolves by default.
   * `alsoTraceAwsBranch` models an app that added the other branch through
   * `outputFileTracingIncludes`.
   */
  async function stageExternal(alsoTraceAwsBranch: boolean): Promise<void> {
    const pkgDir = path.join(projectDir, "node_modules", "@aws-blocks", "core");
    await fsp.mkdir(path.join(pkgDir, "dist"), { recursive: true });
    await fsp.writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@aws-blocks/core",
        version: "1.0.0",
        exports: {
          ".": {
            "aws-runtime": "./dist/index.aws.js",
            default: "./dist/index.mock.js",
          },
        },
      }),
    );
    await fsp.writeFile(
      path.join(pkgDir, "dist", "index.mock.js"),
      "module.exports = { impl: 'mock' };\n",
    );
    await fsp.writeFile(
      path.join(pkgDir, "dist", "index.aws.js"),
      "module.exports = { impl: 'aws' };\n",
    );

    const routeNftDir = path.join(distDir, "server", "app", "api", "hello");
    await fsp.mkdir(routeNftDir, { recursive: true });
    const traced = [
      path.join(pkgDir, "package.json"),
      path.join(pkgDir, "dist", "index.mock.js"),
      ...(alsoTraceAwsBranch
        ? [path.join(pkgDir, "dist", "index.aws.js")]
        : []),
    ].map((absolute) => path.relative(routeNftDir, absolute));
    await fsp.writeFile(
      path.join(routeNftDir, "route.js.nft.json"),
      JSON.stringify({ version: 1, files: traced }),
    );
  }

  it("warns, naming the package, condition, and escape hatch", async () => {
    await stageExternal(false);

    await generateCompute(makeCtx(), amplifyDir, "default");

    const output = warnings.join("\n");
    expect(output).toContain("@aws-blocks/core");
    expect(output).toContain("aws-runtime");
    expect(output).toContain("./dist/index.aws.js");
    expect(output).toContain("outputFileTracingIncludes");
  });

  it("stays silent when the other branch was traced into the bundle", async () => {
    await stageExternal(true);

    await generateCompute(makeCtx(), amplifyDir, "default");

    expect(warnings.join("\n")).not.toContain("aws-runtime");
  });

  it("stays silent when the deployment declares no condition", async () => {
    // The default for every app today, and the reason this check cannot warn on
    // the ecosystem's inert conditions.
    delete process.env.AMPLIFY_RUNTIME_CONDITIONS;
    await stageExternal(false);

    await generateCompute(makeCtx(), amplifyDir, "default");

    expect(warnings.join("\n")).not.toContain("aws-runtime");
  });

  it("does not fail the build over a condition the runtime may never activate", async () => {
    // Upstream Next and Vercel trace the same way and ship happily, so this must
    // stay a diagnostic: the bundle is still assembled in full.
    await stageExternal(false);

    await expect(
      generateCompute(makeCtx(), amplifyDir, "default"),
    ).resolves.toBeUndefined();

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(
        path.join(
          computeAppDir,
          "node_modules",
          "@aws-blocks",
          "core",
          "dist",
          "index.mock.js",
        ),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(computeAppDir, "server.cjs"))).toBe(true);
  });
});

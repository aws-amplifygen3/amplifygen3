import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findUntracedConditionBranches,
  readRuntimeConditions,
  reportUntracedConditionBranches,
} from "../src/external-conditions.js";
import type { CopiedManifest } from "../src/external-conditions.js";

let root: string;
let install: string;
let bundle: string;

const AWS_RUNTIME = ["aws-runtime"];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amplify-next-conditions-"));
  install = path.join(root, "install");
  bundle = path.join(root, "bundle");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Writes a package manifest into a fake install and copies it into a fake
 * bundle the way the trace-driven copy does, then lists the bundle files that
 * copy happened to bring along.
 */
function stage(
  pkg: string,
  manifest: Record<string, unknown>,
  bundledFiles: string[] = [],
): CopiedManifest {
  const srcDir = path.join(install, "node_modules", pkg);
  const destDir = path.join(bundle, "node_modules", pkg);
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(destDir, { recursive: true });
  const src = path.join(srcDir, "package.json");
  const dest = path.join(destDir, "package.json");
  fs.writeFileSync(src, JSON.stringify(manifest));
  fs.writeFileSync(dest, JSON.stringify(manifest));
  for (const relative of bundledFiles) {
    const target = path.join(destDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "// traced\n");
  }
  return { src, dest };
}

/** The reported shape: mock branch traced, aws branch not. */
function stageAwsBlocks(bundledFiles: string[]): CopiedManifest {
  return stage(
    "@aws-blocks/core",
    {
      name: "@aws-blocks/core",
      exports: {
        ".": {
          "aws-runtime": "./dist/index.aws.js",
          default: "./dist/index.mock.js",
        },
      },
    },
    bundledFiles,
  );
}

describe("readRuntimeConditions", () => {
  it("reads an explicit comma-separated list", () => {
    expect(
      readRuntimeConditions({
        AMPLIFY_RUNTIME_CONDITIONS: "aws-runtime, other",
      }),
    ).toEqual(["aws-runtime", "other"]);
  });

  it("reads --conditions and -C out of NODE_OPTIONS", () => {
    expect(
      readRuntimeConditions({ NODE_OPTIONS: "--conditions=aws-runtime" }),
    ).toEqual(["aws-runtime"]);
    expect(
      readRuntimeConditions({
        NODE_OPTIONS: "--enable-source-maps -C internal",
      }),
    ).toEqual(["internal"]);
    expect(
      readRuntimeConditions({
        NODE_OPTIONS: "--conditions aws-runtime --max-old-space-size=2048",
      }),
    ).toEqual(["aws-runtime"]);
  });

  it("merges both sources and dedupes", () => {
    expect(
      readRuntimeConditions({
        AMPLIFY_RUNTIME_CONDITIONS: "aws-runtime",
        NODE_OPTIONS: "--conditions=aws-runtime --conditions=extra",
      }),
    ).toEqual(["aws-runtime", "extra"]);
  });

  it("drops conditions Node resolves anyway, and empty input", () => {
    // Naming these changes nothing about which branch gets traced.
    expect(
      readRuntimeConditions({
        AMPLIFY_RUNTIME_CONDITIONS:
          "node, import,, require,default,module-sync",
      }),
    ).toEqual([]);
    expect(readRuntimeConditions({})).toEqual([]);
  });
});

describe("findUntracedConditionBranches", () => {
  it("reports a declared condition whose branch never reached the bundle", () => {
    const manifest = stageAwsBlocks(["dist/index.mock.js"]);

    const findings = findUntracedConditionBranches([manifest], AWS_RUNTIME);

    expect(findings).toHaveLength(1);
    expect(findings[0].packageName).toBe("@aws-blocks/core");
    expect(findings[0].condition).toBe("aws-runtime");
    expect(findings[0].target).toBe("./dist/index.aws.js");
    expect(findings[0].missingPath).toBe(
      path.join(bundle, "node_modules/@aws-blocks/core/dist/index.aws.js"),
    );
  });

  it("reports nothing when the deployment declares no condition", () => {
    // The default for every app today: silence, whatever packages declare.
    expect(findUntracedConditionBranches([stageAwsBlocks([])], [])).toEqual([]);
  });

  it("stays silent once the branch is in the bundle", () => {
    // What `outputFileTracingIncludes` produces: both branches shipped. The
    // finding has to disappear, or the warning outlives the fix.
    const manifest = stageAwsBlocks([
      "dist/index.mock.js",
      "dist/index.aws.js",
    ]);

    expect(findUntracedConditionBranches([manifest], AWS_RUNTIME)).toEqual([]);
  });

  it("ignores conditions the runtime never declared", () => {
    // Measured against a real install: `@aws-sdk/core` declares `module` and
    // `rxjs` declares `es2015`, both pointing at ESM trees a Lambda bundle
    // legitimately lacks. Reporting them would fire on ordinary apps.
    const awsSdk = stage("@aws-sdk/core", {
      name: "@aws-sdk/core",
      exports: {
        ".": {
          types: "./dist-types/index.d.ts",
          module: "./dist-es/index.js",
          node: "./dist-cjs/index.js",
          import: "./dist-es/index.js",
          require: "./dist-cjs/index.js",
        },
      },
    });
    const rxjs = stage("rxjs", {
      name: "rxjs",
      exports: {
        ".": {
          node: "./dist/cjs/index.js",
          require: "./dist/cjs/index.js",
          es2015: "./dist/esm/index.js",
          default: "./dist/esm5/index.js",
        },
      },
    });

    expect(findUntracedConditionBranches([awsSdk, rxjs], AWS_RUNTIME)).toEqual(
      [],
    );
  });

  it("prunes a declared condition nested under one nothing selects", () => {
    // Nothing under `browser` is reachable in Lambda, so the branch inside it
    // is not a finding even though the condition is declared.
    const manifest = stage("nested-foreign", {
      name: "nested-foreign",
      exports: {
        ".": {
          browser: { "aws-runtime": "./browser.aws.js" },
          default: "./node.js",
        },
      },
    });

    expect(findUntracedConditionBranches([manifest], AWS_RUNTIME)).toEqual([]);
  });

  it("reports leaves nested below a declared condition, keyed by that condition", () => {
    const manifest = stage("nested", {
      name: "nested",
      exports: {
        ".": {
          "aws-runtime": { import: "./aws.mjs", require: "./aws.cjs" },
          default: "./mock.js",
        },
      },
    });

    const findings = findUntracedConditionBranches([manifest], AWS_RUNTIME);

    expect(findings.map((f) => f.target)).toEqual(["./aws.cjs", "./aws.mjs"]);
    expect(new Set(findings.map((f) => f.condition))).toEqual(
      new Set(["aws-runtime"]),
    );
  });

  it("walks every subpath, not just the root", () => {
    const manifest = stage("subpaths", {
      name: "subpaths",
      exports: {
        ".": { default: "./index.js" },
        "./client": {
          "aws-runtime": "./client.aws.js",
          default: "./client.mock.js",
        },
      },
    });

    const findings = findUntracedConditionBranches([manifest], AWS_RUNTIME);

    expect(findings).toHaveLength(1);
    expect(findings[0].target).toBe("./client.aws.js");
  });

  it("skips wildcard targets it cannot enumerate", () => {
    const manifest = stage("wildcards", {
      name: "wildcards",
      exports: {
        "./*": { "aws-runtime": "./aws/*.js", default: "./mock/*.js" },
      },
    });

    expect(findUntracedConditionBranches([manifest], AWS_RUNTIME)).toEqual([]);
  });

  it("tolerates a string exports field, an absent one, and unparseable JSON", () => {
    const stringExports = stage("string-exports", {
      name: "string-exports",
      exports: "./index.js",
    });
    const noExports = stage("no-exports", {
      name: "no-exports",
      main: "./index.js",
    });
    const broken = stage("broken", { name: "broken" });
    fs.writeFileSync(broken.src, "{ not json");

    expect(
      findUntracedConditionBranches(
        [stringExports, noExports, broken],
        AWS_RUNTIME,
      ),
    ).toEqual([]);
  });

  it("names the package by directory when the manifest has no usable name", () => {
    const manifest = stage("anonymous", {
      exports: { ".": { "aws-runtime": "./aws.js", default: "./mock.js" } },
    });

    const findings = findUntracedConditionBranches([manifest], AWS_RUNTIME);

    expect(findings).toHaveLength(1);
    expect(findings[0].packageName).toBe("anonymous");
  });

  it("dedupes and orders findings so the output is stable", () => {
    // One manifest is routinely traced by several per-route nft files, so the
    // same pair can arrive more than once.
    const zeta = stage("zeta", {
      name: "zeta",
      exports: { ".": { "aws-runtime": "./z.js", default: "./m.js" } },
    });
    const alpha = stage("alpha", {
      name: "alpha",
      exports: { ".": { "aws-runtime": "./a.js", default: "./m.js" } },
    });

    const findings = findUntracedConditionBranches(
      [zeta, alpha, zeta],
      AWS_RUNTIME,
    );

    expect(findings.map((f) => f.packageName)).toEqual(["alpha", "zeta"]);
  });
});

describe("reportUntracedConditionBranches", () => {
  function capture(run: () => void): string {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) =>
      warnings.push(args.map(String).join(" "));
    try {
      run();
    } finally {
      console.warn = original;
    }
    return warnings.join("\n");
  }

  it("says nothing when there is nothing to report", () => {
    expect(capture(() => reportUntracedConditionBranches([]))).toBe("");
  });

  it("names the package, the condition, and the way out", () => {
    const output = capture(() =>
      reportUntracedConditionBranches([
        {
          packageName: "@aws-blocks/core",
          condition: "aws-runtime",
          target: "./dist/index.aws.js",
          missingPath:
            "/bundle/node_modules/@aws-blocks/core/dist/index.aws.js",
        },
      ]),
    );

    expect(output).toContain("@aws-blocks/core");
    expect(output).toContain("aws-runtime");
    expect(output).toContain("./dist/index.aws.js");
    expect(output).toContain("outputFileTracingIncludes");
    expect(output).toContain("MODULE_NOT_FOUND");
  });
});

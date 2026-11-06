import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  hasNodeRuntimeMiddleware,
  readFunctionsConfigManifest,
} from "../../src/opennext/adapter/build_analyzer.js";
import { bundleMiddleware } from "../../src/opennext/adapter/middleware_bundler.js";
import { makeMockOptions } from "./helpers/mock-options.js";

/**
 * Next.js >= 15.2 can compile middleware for the Node.js runtime instead of
 * the edge runtime: a `proxy.ts` on 16.0–16.1, or `runtime: "nodejs"` in
 * middleware.ts. It then records the function in
 * functions-config-manifest.json as `/_middleware` and leaves
 * middleware-manifest.json with no `/` entry. The OpenNext path hosts edge
 * middleware only, so this case must fail the build rather than ship an app
 * whose middleware is silently missing.
 */
describe("Node-runtime middleware detection", () => {
  let app: string;
  const write = (rel: string, data: unknown) => {
    const p = path.join(app, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data));
  };
  const edgeManifest = {
    version: 3,
    sortedMiddleware: ["/"],
    middleware: {
      "/": {
        name: "middleware",
        page: "/",
        files: [],
        matchers: [{ regexp: "^/.*$", originalSource: "/:path*" }],
      },
    },
    functions: {},
  };
  const emptyManifest = {
    version: 3,
    sortedMiddleware: [],
    middleware: {},
    functions: {},
  };
  const nodeFunctions = {
    version: 1,
    functions: {
      "/_middleware": { runtime: "nodejs", matchers: [{ regexp: "^/.*$" }] },
    },
  };

  beforeEach(() => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), "nrm-"));
  });
  afterEach(() => {
    fs.rmSync(app, { recursive: true, force: true });
  });

  it("reads functions-config-manifest.json and returns undefined when absent", () => {
    expect(readFunctionsConfigManifest(app)).toBeUndefined();
    write(".next/server/functions-config-manifest.json", nodeFunctions);
    expect(
      readFunctionsConfigManifest(app)?.functions["/_middleware"]?.runtime,
    ).toBe("nodejs");
  });

  it("is false for edge middleware (middleware-manifest has a `/` entry)", () => {
    write(".next/server/middleware-manifest.json", edgeManifest);
    write(".next/server/functions-config-manifest.json", {
      version: 1,
      functions: {},
    });
    expect(hasNodeRuntimeMiddleware(app)).toBe(false);
  });

  it("is false when the app has no middleware at all", () => {
    write(".next/server/middleware-manifest.json", emptyManifest);
    write(".next/server/functions-config-manifest.json", {
      version: 1,
      functions: {},
    });
    expect(hasNodeRuntimeMiddleware(app)).toBe(false);
  });

  it("is true for a proxy.ts / runtime:nodejs middleware (empty middleware-manifest, /_middleware in functions-config)", () => {
    write(".next/server/middleware-manifest.json", emptyManifest);
    write(".next/server/functions-config-manifest.json", nodeFunctions);
    expect(hasNodeRuntimeMiddleware(app)).toBe(true);
  });

  it("edge entry wins even if functions-config also lists /_middleware", () => {
    write(".next/server/middleware-manifest.json", edgeManifest);
    write(".next/server/functions-config-manifest.json", nodeFunctions);
    expect(hasNodeRuntimeMiddleware(app)).toBe(false);
  });

  it("bundleMiddleware refuses the Node-runtime case with the remedy, before touching the output", async () => {
    write(".next/server/middleware-manifest.json", emptyManifest);
    write(".next/server/functions-config-manifest.json", nodeFunctions);
    const buildDir = path.join(app, ".open-next");
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(
      path.join(buildDir, "middleware.mjs"),
      "export default () => {}",
    );
    const out = path.join(app, ".amplify");
    const options = {
      ...makeMockOptions(),
      appBuildOutputPath: app,
      buildDir,
      nextVersion: "16.1.7",
    } as never;

    await expect(bundleMiddleware(options, out)).rejects.toThrow(
      /Node\.js-runtime middleware is not supported/,
    );
    await expect(bundleMiddleware(options, out)).rejects.toThrow(
      /rename proxy\.ts to middleware\.ts/,
    );
    await expect(bundleMiddleware(options, out)).rejects.toThrow(
      /Next\.js >= 16\.2/,
    );
    expect(fs.existsSync(path.join(out, "compute", "middleware"))).toBe(false);
  });
});

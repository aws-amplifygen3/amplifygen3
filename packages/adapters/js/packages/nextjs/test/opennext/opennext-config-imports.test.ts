import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertOpenNextConfigImportsResolve } from "../../src/opennext/preflight.js";
import { build } from "../../src/opennext/build.js";

/**
 * The adapter vendors @opennextjs/aws inside its bundle and does not install
 * it into the app. An open-next.config.ts that imports it must find the app's
 * own copy; without one, the build should stop with the fix, not a bare
 * "Cannot find module" from the type check or esbuild.
 */
describe("assertOpenNextConfigImportsResolve", () => {
  let app: string;
  const version = () => "3.10.4";
  beforeEach(() => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), "opennext-config-imports-"));
    fs.writeFileSync(path.join(app, "package.json"), "{}");
  });
  afterEach(() => fs.rmSync(app, { recursive: true, force: true }));

  const writeConfig = (source: string, dir = app) =>
    fs.writeFileSync(path.join(dir, "open-next.config.ts"), source);
  // A copy shaped like the real package: everything under dist/, exported as ./*.
  const installOpenNext = (root: string) => {
    const dir = path.join(root, "node_modules", "@opennextjs", "aws");
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        version: "3.10.4",
        type: "module",
        exports: { "./*": "./dist/*" },
      }),
    );
    fs.writeFileSync(path.join(dir, "dist", "index.js"), "export {};\n");
  };
  const errorWith = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };

  it("accepts an app without open-next.config.ts", () => {
    expect(() =>
      assertOpenNextConfigImportsResolve(app, { vendoredVersion: version }),
    ).not.toThrow();
  });

  it("accepts a config that does not import @opennextjs/aws", () => {
    writeConfig(
      'export default { default: { override: { wrapper: "node" } } };\n',
    );
    expect(() =>
      assertOpenNextConfigImportsResolve(app, { vendoredVersion: version }),
    ).not.toThrow();
  });

  it.each([
    [
      "import cache from '@opennextjs/aws/overrides/incrementalCache/dummy.js';",
    ],
    [
      'import { type OpenNextConfig, cacheOverride } from "@opennextjs/aws/types/open-next.js";',
    ],
    [
      'import cache, { type Override } from "@opennextjs/aws/overrides/incrementalCache/dummy.js";',
    ],
    ['export { handler } from "@opennextjs/aws/overrides/wrappers/node.js";'],
    ['const c = () => import("@opennextjs/aws/overrides/queue/sqs.js");'],
    ['const c = require("@opennextjs/aws");'],
  ])("names the fix when the app cannot resolve the import: %s", (line) => {
    writeConfig(`${line}\nexport default {};\n`);
    expect(() =>
      assertOpenNextConfigImportsResolve(app, { vendoredVersion: version }),
    ).toThrow(
      /open-next\.config\.ts imports @opennextjs\/aws, which your app does not install.*npm install --save-dev @opennextjs\/aws@3\.10\.4/s,
    );
  });

  it.each([
    [
      '// import type { OpenNextConfig } from "@opennextjs/aws/types/open-next.js";',
    ],
    [
      '/* import cache from "@opennextjs/aws/overrides/incrementalCache/dummy.js"; */',
    ],
    ['/**\n * import x from "@opennextjs/aws";\n */'],
  ])("ignores a commented-out import: %s", (line) => {
    writeConfig(`${line}\nexport default {};\n`);
    expect(() =>
      assertOpenNextConfigImportsResolve(app, { vendoredVersion: version }),
    ).not.toThrow();
  });

  // Type-only imports are erased when the config is compiled, so they need no
  // installed package to build. Next.js's own type check reports them when it
  // runs; an app that turns it off (typescript.ignoreBuildErrors, or a tsconfig
  // that leaves the file out) built with them before, and must still build.
  it.each([
    [
      'import type { OpenNextConfig } from "@opennextjs/aws/types/open-next.js";',
    ],
    ['import type OpenNext from "@opennextjs/aws";'],
    [
      'import { type OpenNextConfig } from "@opennextjs/aws/types/open-next.js";',
    ],
    ['import { type A, type B } from "@opennextjs/aws/types/open-next.js";'],
    [
      'export type { OpenNextConfig } from "@opennextjs/aws/types/open-next.js";',
    ],
    [
      'import type {\n  OpenNextConfig,\n  Override,\n} from "@opennextjs/aws/types/open-next.js";',
    ],
  ])("ignores a type-only import: %s", (line) => {
    writeConfig(`${line}\nexport default {};\n`);
    expect(() =>
      assertOpenNextConfigImportsResolve(app, { vendoredVersion: version }),
    ).not.toThrow();
  });

  it("still sees a value import beside a type-only one", () => {
    writeConfig(
      'import type { OpenNextConfig } from "@opennextjs/aws/types/open-next.js";\nimport cache from "@opennextjs/aws/overrides/incrementalCache/dummy.js";\nexport default {};\n',
    );
    expect(() =>
      assertOpenNextConfigImportsResolve(app, { vendoredVersion: version }),
    ).toThrow(/which your app does not install/);
  });

  it("still sees a real import after a line holding a URL", () => {
    writeConfig(
      'const docs = "https://opennext.js.org/aws";\nimport x from "@opennextjs/aws";\nexport default {};\n',
    );
    expect(() =>
      assertOpenNextConfigImportsResolve(app, { vendoredVersion: version }),
    ).toThrow(/which your app does not install/);
  });

  it("accepts the import when the app installs @opennextjs/aws", () => {
    writeConfig(
      'import cache from "@opennextjs/aws/overrides/incrementalCache/dummy.js";\n',
    );
    installOpenNext(app);
    expect(() =>
      assertOpenNextConfigImportsResolve(app, { vendoredVersion: version }),
    ).not.toThrow();
  });

  it("accepts @opennextjs/aws hoisted to a parent node_modules (workspaces)", () => {
    const nested = path.join(app, "apps", "web");
    fs.mkdirSync(nested, { recursive: true });
    writeConfig(
      'import cache from "@opennextjs/aws/overrides/incrementalCache/dummy.js";\n',
      nested,
    );
    installOpenNext(app);
    expect(() =>
      assertOpenNextConfigImportsResolve(nested, { vendoredVersion: version }),
    ).not.toThrow();
  });

  it("asks the module resolver, so an install without node_modules (Yarn PnP) counts", () => {
    writeConfig('import x from "@opennextjs/aws";\n');
    const resolve = vi.fn(
      () => "/yarn/cache/@opennextjs-aws.zip/dist/index.js",
    );
    expect(() =>
      assertOpenNextConfigImportsResolve(app, {
        vendoredVersion: version,
        resolve,
      }),
    ).not.toThrow();
    expect(resolve).toHaveBeenCalledWith("@opennextjs/aws/index.js", app);
  });

  it("counts an installed copy whose exports omit index.js as installed", () => {
    writeConfig('import x from "@opennextjs/aws";\n');
    expect(() =>
      assertOpenNextConfigImportsResolve(app, {
        vendoredVersion: version,
        resolve: errorWith("ERR_PACKAGE_PATH_NOT_EXPORTED"),
      }),
    ).not.toThrow();
  });

  it("does not look the vendored version up unless it reports the error", () => {
    const lookup = vi.fn(version);
    assertOpenNextConfigImportsResolve(app, { vendoredVersion: lookup });
    writeConfig("export default {};\n");
    assertOpenNextConfigImportsResolve(app, { vendoredVersion: lookup });
    writeConfig('import x from "@opennextjs/aws";\n');
    installOpenNext(app);
    assertOpenNextConfigImportsResolve(app, { vendoredVersion: lookup });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("still reports the fix when the version lookup itself fails", () => {
    writeConfig('import x from "@opennextjs/aws";\n');
    expect(() =>
      assertOpenNextConfigImportsResolve(app, {
        vendoredVersion: errorWith("ENOENT"),
      }),
    ).toThrow(
      /which your app does not install.*npm install --save-dev @opennextjs\/aws@/s,
    );
  });

  it("defaults to the version of the @opennextjs/aws the adapter runs", () => {
    writeConfig('import x from "@opennextjs/aws";\n');
    expect(() => assertOpenNextConfigImportsResolve(app)).toThrow(
      /npm install --save-dev @opennextjs\/aws@\d+\.\d+\.\d+/,
    );
  });
});

describe("build", () => {
  let app: string;
  beforeEach(() => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), "opennext-config-build-"));
    fs.writeFileSync(path.join(app, "package.json"), "{}");
  });
  afterEach(() => fs.rmSync(app, { recursive: true, force: true }));

  it("stops before compiling a config whose @opennextjs/aws import the app cannot resolve", async () => {
    fs.writeFileSync(
      path.join(app, "open-next.config.ts"),
      'import cache from "@opennextjs/aws/overrides/incrementalCache/dummy.js";\nexport default {};\n',
    );
    await expect(build(app)).rejects.toThrow(/which your app does not install/);
  });
});

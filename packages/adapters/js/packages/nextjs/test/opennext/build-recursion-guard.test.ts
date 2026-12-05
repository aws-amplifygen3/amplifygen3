import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const BUILD_ACTIVE_ENV = "AMPLIFY_NEXT_BUILD_ACTIVE";

// A real app directory with a package.json on disk, so build.ts's build-script
// probe (hasBuildScript) reads actual content. Created fresh per test.
let appDir: string;
let tmpRoot: string;

// Mutable options the mocked getNormalizedOptions returns, so individual tests
// can model different layouts (e.g. a monorepo where package.json is not in the
// app dir). Reset in beforeEach to the default co-located-package.json layout.
const optionsRef = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}));

const resolveFailure = vi.hoisted(() => ({ current: false }));

function defaultOptions() {
  return {
    appPath: appDir,
    appPackageJsonPath: path.join(appDir, "package.json"),
    nextVersion: "16.2.0",
    minify: true,
    config: {} as Record<string, unknown>,
  };
}

// build.ts delegates the whole Next.js 16.2+ build to the native adapter, so the
// only behaviour worth exercising here is the branch selection and the sentinel
// bookkeeping. Everything that touches the filesystem or spawns a real build is
// mocked; compareSemver stays real so the >=16.2 gate is evaluated for real.
vi.mock("../../src/opennext/utils.js", () => ({
  compileConfig: vi.fn(async () => ({ config: {}, buildDir: "/tmp/build" })),
  getNormalizedOptions: vi.fn(() => optionsRef.current),
  runNextBuild: vi.fn(async () => {}),
}));

vi.mock("@opennextjs/aws/build/buildNextApp.js", () => ({
  buildNextjsApp: vi.fn(),
  setStandaloneBuildMode: vi.fn(),
}));

// Preflight is covered by build-preflight.test.ts; these tests use app paths
// that do not exist on disk.
vi.mock("../../src/opennext/preflight.js", () => ({
  assertOpenNextConfigImportsResolve: vi.fn(),
  assertNextjsApp: vi.fn(),
  initOutputDir: vi.fn(),
}));

vi.mock("@opennextjs/aws/build/helper.js", async (importActual) => {
  const actual =
    await importActual<typeof import("@opennextjs/aws/build/helper.js")>();
  return {
    ...actual,
    printNextjsVersion: vi.fn(),
  };
});

// Only the adapter specifier fails, and only while armed, so every other
// createRequire caller in the graph keeps resolving for real.
vi.mock("node:module", async (importActual) => {
  const actual = await importActual<typeof import("node:module")>();
  return {
    ...actual,
    createRequire: (specifier: string | URL) => {
      const real = actual.createRequire(specifier);
      if (!resolveFailure.current) return real;
      const patched = ((request: string) => real(request)) as NodeJS.Require;
      patched.resolve = ((request: string) => {
        if (request === "@aws-amplifygen3/adapter-nextjs") {
          throw Object.assign(new Error("Cannot find module"), {
            code: "MODULE_NOT_FOUND",
          });
        }
        return real.resolve(request);
      }) as NodeJS.RequireResolve;
      return patched;
    },
  };
});

vi.mock("@opennextjs/aws/build/utils.js", () => ({ printHeader: vi.fn() }));
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Imported at the top of build.ts but only used on the <16.2 path; stub so the
// module graph loads without pulling in the heavy real implementations.
vi.mock("@opennextjs/aws/build/compileCache.js", () => ({
  compileCache: vi.fn(),
}));
vi.mock("@opennextjs/aws/build/createAssets.js", () => ({
  createStaticAssets: vi.fn(),
}));
vi.mock("@opennextjs/aws/build/createMiddleware.js", () => ({
  createMiddleware: vi.fn(async () => {}),
}));
vi.mock("../../src/opennext/createServerBundle.js", () => ({
  createServerBundle: vi.fn(async () => {}),
}));
vi.mock("../../src/opennext/createAmplifyBundle.js", () => ({
  createAmplifyBundle: vi.fn(async () => {}),
}));

import {
  build,
  isSelfReferentialBuildCommand,
} from "../../src/opennext/build.js";
import {
  buildNextjsApp,
  setStandaloneBuildMode,
} from "@opennextjs/aws/build/buildNextApp.js";
import { runNextBuild } from "../../src/opennext/utils.js";

// The scaffolded Next.js build command is the adapter CLI itself
// (`npx @aws-amplifygen3/adapter-nextjs`), so a project that never set `buildCommand`
// has a build script that points straight back at build(). Writing it into the
// app package.json models exactly that default shape.
const SELF_REFERENTIAL_SCRIPT = "adapter-nextjs build";

function writeAppPackageJson(scripts: Record<string, string>): void {
  writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify({ name: "app", scripts }),
  );
}

const ADAPTER_PATH_ENV = "NEXT_ADAPTER_PATH";
const BUILD_TARGET_ENV = "AMPLIFY_NEXT_BUILD_TARGET";
const ADAPTER_PACKAGE = "@aws-amplifygen3/adapter-nextjs";

// Next.js resolves adapterPath from inside its OWN package, walking node_modules
// up from where `next` lives — a bare specifier never reaches an npx cache.
// So the value handed to Next must be an absolute, existing path.
function expectResolvedAdapterPath(value: string | undefined): void {
  if (value === undefined) {
    throw new Error(`${ADAPTER_PATH_ENV} was not set`);
  }
  expect(value).not.toBe(ADAPTER_PACKAGE);
  expect(path.isAbsolute(value)).toBe(true);
  expect(existsSync(value)).toBe(true);
}

describe("build() recursion guard", () => {
  let priorEnv: string | undefined;
  let priorAdapterPath: string | undefined;
  let priorTarget: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "opennext-build-guard-"));
    appDir = path.join(tmpRoot, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "app", scripts: { build: "next build" } }),
    );
    optionsRef.current = defaultOptions();
    resolveFailure.current = false;
    priorEnv = process.env[BUILD_ACTIVE_ENV];
    priorAdapterPath = process.env[ADAPTER_PATH_ENV];
    priorTarget = process.env[BUILD_TARGET_ENV];
    delete process.env[BUILD_ACTIVE_ENV];
    delete process.env[ADAPTER_PATH_ENV];
    delete process.env[BUILD_TARGET_ENV];
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
    restore(BUILD_ACTIVE_ENV, priorEnv);
    restore(ADAPTER_PATH_ENV, priorAdapterPath);
    restore(BUILD_TARGET_ENV, priorTarget);
  });

  function restore(key: string, value: string | undefined) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  it("runs the project build script and leaves no sentinel behind", async () => {
    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expect(runNextBuild).not.toHaveBeenCalled();
    expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
  });

  it("runs the project build script on every in-process call (no leaked state)", async () => {
    await build();
    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(2);
    expect(runNextBuild).not.toHaveBeenCalled();
  });

  it("falls back to `next build` when THIS app is already in the in-flight set, preserving it", async () => {
    // The sentinel holds THIS app's canonical path — true recursion (the app's
    // build script re-invoking Amplify for itself).
    const sentinel = realpathSync(appDir);
    process.env[BUILD_ACTIVE_ENV] = sentinel;

    await build();

    expect(runNextBuild).toHaveBeenCalledTimes(1);
    expect(buildNextjsApp).not.toHaveBeenCalled();
    expect(process.env[BUILD_ACTIVE_ENV]).toBe(sentinel);
  });

  it("runs this app's build script when a DIFFERENT app is in flight (not recursion)", async () => {
    // A repo-level build command already building another app in the same tree.
    // This is a distinct app, so its own build script must still run rather than
    // being forced onto a bare `next build`.
    const otherApp = "/some/other/app";
    process.env[BUILD_ACTIVE_ENV] = otherApp;

    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expect(runNextBuild).not.toHaveBeenCalled();
    // The other app is preserved in the sentinel afterwards.
    expect(process.env[BUILD_ACTIVE_ENV]).toBe(otherApp);
  });

  it("adds this app to the in-flight set during buildNextjsApp alongside an already-building app", async () => {
    const otherApp = "/some/other/app";
    process.env[BUILD_ACTIVE_ENV] = otherApp;
    const thisKey = realpathSync(appDir);

    let sentinelDuringCall: string | undefined;
    vi.mocked(buildNextjsApp).mockImplementation(() => {
      sentinelDuringCall = process.env[BUILD_ACTIVE_ENV];
    });

    await build();

    // Both apps present in the set during the nested build (newline-joined)...
    const active = new Set((sentinelDuringCall ?? "").split("\n"));
    expect(active.has(otherApp)).toBe(true);
    expect(active.has(thisKey)).toBe(true);
    // ...and restored to just the pre-existing app afterwards.
    expect(process.env[BUILD_ACTIVE_ENV]).toBe(otherApp);
  });

  it("restores a pre-existing sentinel value rather than deleting it", async () => {
    process.env[BUILD_ACTIVE_ENV] = "outer-value";

    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expect(process.env[BUILD_ACTIVE_ENV]).toBe("outer-value");
  });

  it("runs `next build` in the app dir for an unconfigured single-version monorepo (package.json resolves to repo root)", async () => {
    // No buildCommand, no packageJsonPath, and no package.json in the app dir:
    // OpenNext implicitly resolves appPackageJsonPath to the monorepo root.
    // Running the root build script there would target the wrong package, so we
    // fall back to a bare `next build` in the app dir.
    optionsRef.current = {
      ...defaultOptions(),
      appPath: "/mono/apps/web",
      appPackageJsonPath: "/mono/package.json",
    };

    await build();

    expect(runNextBuild).toHaveBeenCalledTimes(1);
    expect(runNextBuild).toHaveBeenCalledWith(
      "/mono/apps/web",
      expect.objectContaining({ NEXT_ADAPTER_PATH: expect.any(String) }),
    );
    expectResolvedAdapterPath(
      vi.mocked(runNextBuild).mock.calls[0][1]?.NEXT_ADAPTER_PATH,
    );
    expect(buildNextjsApp).not.toHaveBeenCalled();
    expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
  });

  it("runs the configured buildCommand even when package.json is above the app dir", async () => {
    // A monorepo that intentionally uses a repo-root package.json plus a
    // buildCommand (workspace filtering, codegen, --turbopack, env setup). Those
    // steps must run, so the project build script is honored despite the
    // package.json living above the app dir.
    optionsRef.current = {
      ...defaultOptions(),
      appPath: "/mono/apps/web",
      appPackageJsonPath: "/mono/package.json",
      config: { buildCommand: "pnpm --filter web build" },
    };

    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expect(runNextBuild).not.toHaveBeenCalled();
    expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
  });

  it("runs the project build script when packageJsonPath points at a package.json with a build script above the app dir", async () => {
    // A monorepo that intentionally uses a repo-root package.json (with a build
    // script) plus packageJsonPath. The build script must run, so the project
    // build script is honored despite the package.json living above the app dir.
    const monoRoot = path.join(tmpRoot, "mono");
    mkdirSync(path.join(monoRoot, "apps", "web"), { recursive: true });
    writeFileSync(
      path.join(monoRoot, "package.json"),
      JSON.stringify({ name: "mono", scripts: { build: "next build" } }),
    );
    optionsRef.current = {
      ...defaultOptions(),
      appPath: path.join(monoRoot, "apps", "web"),
      appPackageJsonPath: path.join(monoRoot, "package.json"),
      config: { packageJsonPath: "package.json" },
    };

    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expect(runNextBuild).not.toHaveBeenCalled();
    expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
  });

  it("runs `next build` when packageJsonPath points at a package.json with no build script", async () => {
    // packageJsonPath only selects WHICH package.json buildNextjsApp runs from;
    // it does not guarantee a `build` script. When the pointed package.json has
    // none, buildNextjsApp would run `<packager> run build` and fail with
    // "missing script: build", so we must fall back to a bare `next build`.
    writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { next: "16.2.0" } }),
    );
    optionsRef.current = {
      ...defaultOptions(),
      config: { packageJsonPath: "package.json" },
    };

    await build();

    expect(runNextBuild).toHaveBeenCalledTimes(1);
    expect(runNextBuild).toHaveBeenCalledWith(
      appDir,
      expect.objectContaining({ NEXT_ADAPTER_PATH: expect.any(String) }),
    );
    expectResolvedAdapterPath(
      vi.mocked(runNextBuild).mock.calls[0][1]?.NEXT_ADAPTER_PATH,
    );
    expect(buildNextjsApp).not.toHaveBeenCalled();
    expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
  });

  it("runs `next build` when the app package.json has no build script", async () => {
    // A Next 16.2 app with a package-local package.json that carries deps but
    // no `build` script. buildNextjsApp would run `<packager> run build` and
    // fail with "missing script: build"; a bare `next build` succeeds and needs
    // no script, so we must fall back to runNextBuild.
    writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { next: "16.2.0" } }),
    );

    await build();

    expect(runNextBuild).toHaveBeenCalledTimes(1);
    expect(runNextBuild).toHaveBeenCalledWith(
      appDir,
      expect.objectContaining({ NEXT_ADAPTER_PATH: expect.any(String) }),
    );
    expectResolvedAdapterPath(
      vi.mocked(runNextBuild).mock.calls[0][1]?.NEXT_ADAPTER_PATH,
    );
    expect(buildNextjsApp).not.toHaveBeenCalled();
    expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
  });

  it("runs the configured buildCommand even when the app package.json has no build script", async () => {
    // An explicit buildCommand is a deliberate signal from the customer and
    // does not depend on a package.json `build` script, so it is honored even
    // when the app package.json defines none.
    writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { next: "16.2.0" } }),
    );
    optionsRef.current = {
      ...defaultOptions(),
      config: { buildCommand: "pnpm build:app" },
    };

    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expect(runNextBuild).not.toHaveBeenCalled();
    expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
  });

  it("passes NEXT_ADAPTER_PATH to the `next build` fork's env without mutating parent env", async () => {
    // The fallback path must scope the adapter to just its own child fork; a
    // repo-wide build command spawns a `next build` per app and a process-global
    // adapter path would make sibling apps emit `.amplify` for the wrong app.
    writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { next: "16.2.0" } }),
    );

    await build();

    expect(runNextBuild).toHaveBeenCalledTimes(1);
    const [, forkEnv] = vi.mocked(runNextBuild).mock.calls[0];
    expectResolvedAdapterPath(forkEnv?.NEXT_ADAPTER_PATH);
    // The fork carries the target app so the adapter knows which app to emit.
    expect(forkEnv?.AMPLIFY_NEXT_BUILD_TARGET).toBe(appDir);
    // The parent process is left untouched so nothing else inherits it.
    expect(process.env[ADAPTER_PATH_ENV]).toBeUndefined();
    expect(process.env[BUILD_TARGET_ENV]).toBeUndefined();
  });

  it("sets NEXT_ADAPTER_PATH and the build target during the buildNextjsApp call, then restores both", async () => {
    // buildNextjsApp runs the project build script (which may build sibling apps
    // via `turbo run build`) and inherits process.env. The adapter path plus the
    // target app path must be set DURING the call — the target pins the adapter
    // to this app so sibling `next build`s no-op — and both restored afterwards.
    let adapterDuringCall: string | undefined;
    let targetDuringCall: string | undefined;
    vi.mocked(buildNextjsApp).mockImplementation(() => {
      adapterDuringCall = process.env[ADAPTER_PATH_ENV];
      targetDuringCall = process.env[BUILD_TARGET_ENV];
    });

    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expectResolvedAdapterPath(adapterDuringCall);
    expect(targetDuringCall).toBe(appDir);
    expect(process.env[ADAPTER_PATH_ENV]).toBeUndefined();
    expect(process.env[BUILD_TARGET_ENV]).toBeUndefined();
  });

  it("restores a pre-existing parent NEXT_ADAPTER_PATH rather than deleting it", async () => {
    process.env[ADAPTER_PATH_ENV] = "custom-adapter";

    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expect(process.env[ADAPTER_PATH_ENV]).toBe("custom-adapter");
  });

  it("fails loudly naming the adapter package when resolution fails, never falling back to the bare specifier", async () => {
    resolveFailure.current = true;

    await expect(build()).rejects.toThrow(ADAPTER_PACKAGE);
    expect(buildNextjsApp).not.toHaveBeenCalled();
    expect(runNextBuild).not.toHaveBeenCalled();
    expect(process.env[ADAPTER_PATH_ENV]).toBeUndefined();
  });

  it("does not resolve the adapter on the pre-16.2 OpenNext path", async () => {
    // Resolution is lazy: a failure must not break Next 14.2-16.1, which never
    // uses the native adapter.
    resolveFailure.current = true;
    optionsRef.current = { ...defaultOptions(), nextVersion: "15.5.15" };

    await build();

    expect(buildNextjsApp).toHaveBeenCalledTimes(1);
    expect(process.env[ADAPTER_PATH_ENV]).toBeUndefined();
  });

  it("runs `next build` when the app build script re-invokes this adapter", async () => {
    // The scaffolded build script IS the adapter, so honoring it
    // would execSync `npm run build` -> adapter -> `npm run build` forever.
    // Caught statically, so nothing recursive is ever spawned.
    writeAppPackageJson({ build: SELF_REFERENTIAL_SCRIPT });

    await build();

    expect(runNextBuild).toHaveBeenCalledTimes(1);
    expect(buildNextjsApp).not.toHaveBeenCalled();
  });

  it("runs `next build` when the configured buildCommand re-invokes this adapter", async () => {
    // An explicit buildCommand is normally honored unconditionally, but it is
    // still a command that can point back at the adapter.
    optionsRef.current = {
      ...defaultOptions(),
      config: { buildCommand: "npx @aws-amplifygen3/adapter-nextjs" },
    };

    await build();

    expect(runNextBuild).toHaveBeenCalledTimes(1);
    expect(buildNextjsApp).not.toHaveBeenCalled();
  });

  describe("Next.js < 16.2 (OpenNext path)", () => {
    // The pre-16.2 path drives the build through the same buildNextjsApp, so it
    // recurses identically — this is the version the bug was reported against
    // (Next.js 15).
    beforeEach(() => {
      optionsRef.current = { ...defaultOptions(), nextVersion: "15.5.15" };
    });

    it("runs the project build script when it does not re-invoke the adapter", async () => {
      await build();

      expect(buildNextjsApp).toHaveBeenCalledTimes(1);
      expect(runNextBuild).not.toHaveBeenCalled();
      expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
    });

    it("runs `next build` instead of recursing when the build script is the adapter", async () => {
      writeAppPackageJson({ build: SELF_REFERENTIAL_SCRIPT });

      await build();

      expect(runNextBuild).toHaveBeenCalledTimes(1);
      expect(runNextBuild).toHaveBeenCalledWith(appDir, expect.any(Object));
      expect(buildNextjsApp).not.toHaveBeenCalled();
    });

    it("never wires the native adapter into the `next build` fork", async () => {
      // NEXT_ADAPTER_PATH is a 16.2+ API. Setting it for Next 15 would hand
      // `next build` an adapter it cannot use.
      writeAppPackageJson({ build: SELF_REFERENTIAL_SCRIPT });

      await build();

      const [, forkEnv] = vi.mocked(runNextBuild).mock.calls[0];
      expect(forkEnv?.NEXT_ADAPTER_PATH).toBeUndefined();
      expect(process.env[ADAPTER_PATH_ENV]).toBeUndefined();
    });

    it("forces standalone mode before forking `next build`", async () => {
      // setStandaloneBuildMode exports NEXT_PRIVATE_STANDALONE on process.env,
      // which the fork inherits. createServerBundle needs that standalone
      // output, so the ordering is load-bearing, not incidental.
      writeAppPackageJson({ build: SELF_REFERENTIAL_SCRIPT });

      await build();

      expect(setStandaloneBuildMode).toHaveBeenCalledTimes(1);
      expect(
        vi.mocked(setStandaloneBuildMode).mock.invocationCallOrder[0],
      ).toBeLessThan(vi.mocked(runNextBuild).mock.invocationCallOrder[0]);
    });

    it("runs `next build` when this app is already in the in-flight set", async () => {
      // Backstop for a build script that re-enters the adapter indirectly
      // (`turbo run build`, `npm-run-all`) rather than naming it outright.
      const sentinel = realpathSync(appDir);
      process.env[BUILD_ACTIVE_ENV] = sentinel;

      await build();

      expect(runNextBuild).toHaveBeenCalledTimes(1);
      expect(buildNextjsApp).not.toHaveBeenCalled();
      expect(process.env[BUILD_ACTIVE_ENV]).toBe(sentinel);
    });

    it("runs `next build` when the app package.json declares no build script", async () => {
      // `<packager> run build` would fail with "missing script: build"; a bare
      // `next build` needs no script.
      writeFileSync(
        path.join(appDir, "package.json"),
        JSON.stringify({ name: "app", dependencies: { next: "15.3.0" } }),
      );

      await build();

      expect(runNextBuild).toHaveBeenCalledTimes(1);
      expect(buildNextjsApp).not.toHaveBeenCalled();
    });

    it("marks this app in-flight during the project build, then restores the sentinel", async () => {
      let sentinelDuringCall: string | undefined;
      vi.mocked(buildNextjsApp).mockImplementation(() => {
        sentinelDuringCall = process.env[BUILD_ACTIVE_ENV];
      });

      await build();

      expect(sentinelDuringCall).toBe(realpathSync(appDir));
      expect(process.env[BUILD_ACTIVE_ENV]).toBeUndefined();
    });
  });
});

describe("isSelfReferentialBuildCommand", () => {
  it.each([
    // Published CLI bin name, with and without the optional `build` verb.
    "adapter-nextjs",
    "adapter-nextjs build",
    // npx / scoped specifier forms, as scaffolded into amplify.jsonc.
    "npx @aws-amplifygen3/adapter-nextjs",
    "npx @aws-amplifygen3/adapter-nextjs build",
    "pnpm dlx @aws-amplifygen3/adapter-nextjs",
    // Previous bin name, still present in existing projects.
    "opennext-adapter",
    "opennext-adapter build",
    // Direct path into node_modules/.bin.
    "./node_modules/.bin/adapter-nextjs",
    "./node_modules/.bin/opennext-adapter",
    // The Amplify CLI's build verb, which delegates back into build().
    "amplifygen3 build",
    "npx amplifygen3 build",
    // Chained and wrapped forms: the adapter is not the first word.
    "next build && adapter-nextjs",
    "prisma generate; npx @aws-amplifygen3/adapter-nextjs build",
    "run-p lint adapter-nextjs",
    "next build && opennext-adapter",
  ])("detects `%s` as self-referential", (command) => {
    expect(isSelfReferentialBuildCommand(command)).toBe(true);
  });

  it.each([
    // The build commands we want to keep honoring. `build-amplify.mjs` is the
    // sample app's wrapper (README): it reaches build() through `node`, not
    // through any bin name the guard scans for, so it is not detectable.
    "next build",
    "next build --turbopack",
    "prisma generate && next build",
    "turbo run build --filter=web",
    "pnpm --filter web build",
    "next build && node ./build-amplify.mjs",
    // The CLI without the build verb does not re-enter the build.
    "amplifygen3 deploy",
    // Names that merely CONTAIN a CLI or adapter token must not match: the
    // `amplifygen3` token here is preceded by `-` or lacks the `build` verb,
    // and the adapter bin names are preceded by `-`.
    "node scripts/amplifygen3-upload.js",
    "create-amplifygen3 build",
    "my-adapter-nextjs-wrapper",
    "my-opennext-adapter-wrapper",
  ])("does not flag `%s`", (command) => {
    expect(isSelfReferentialBuildCommand(command)).toBe(false);
  });
});

// `.open-next/` is scratch; after the Amplify bundle exists it must not stay in
// the project (it is tens of MB and not gitignored). A failed bundle keeps it.
describe("Next.js < 16.2 (OpenNext path) scratch cleanup", () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "open-next-scratch-"));
    writeFileSync(path.join(scratch, "marker"), "x");
    optionsRef.current = {
      ...defaultOptions(),
      nextVersion: "15.5.15",
      outputDir: scratch,
    };
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    delete process.env.AMPLIFY_KEEP_OPEN_NEXT;
  });

  it("removes .open-next after the Amplify bundle is created", async () => {
    await build(appDir);
    expect(existsSync(scratch)).toBe(false);
  });

  it("keeps .open-next when AMPLIFY_KEEP_OPEN_NEXT=1", async () => {
    process.env.AMPLIFY_KEEP_OPEN_NEXT = "1";
    await build(appDir);
    expect(existsSync(path.join(scratch, "marker"))).toBe(true);
  });

  it("warns instead of failing the build when the scratch cannot be removed", async () => {
    // A read-only parent makes the scratch directory itself unremovable (the
    // unlink needs write permission on the parent), as a locked file would.
    const parent = mkdtempSync(path.join(os.tmpdir(), "open-next-locked-"));
    const locked = path.join(parent, ".open-next");
    mkdirSync(locked);
    writeFileSync(path.join(locked, "marker"), "x");
    chmodSync(parent, 0o555);
    optionsRef.current = { ...optionsRef.current, outputDir: locked };
    const logger = (await import("@opennextjs/aws/logger.js")).default;
    try {
      await expect(build(appDir)).resolves.toBeUndefined();
      expect(
        vi
          .mocked(logger.warn)
          .mock.calls.some(([m]) => String(m).includes(locked)),
      ).toBe(true);
    } finally {
      chmodSync(parent, 0o755);
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("keeps .open-next when the bundle step fails", async () => {
    const { createAmplifyBundle } =
      await import("../../src/opennext/createAmplifyBundle.js");
    vi.mocked(createAmplifyBundle).mockRejectedValueOnce(
      new Error("bundle failed"),
    );
    await expect(build(appDir)).rejects.toThrow("bundle failed");
    expect(existsSync(path.join(scratch, "marker"))).toBe(true);
  });
});

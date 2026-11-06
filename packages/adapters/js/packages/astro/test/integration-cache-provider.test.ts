import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { amplifyAdapter } from "../src/integration";
import {
  buildAmplifyCacheProviderConfig,
  CACHE_PROVIDER_FILENAME,
} from "../src/adapter/cache_provider_config";

/**
 * Integration tests for the cache-provider build pipeline.
 *
 * Covers:
 *  - Provider configuration wiring through the real `astro:config:done` hook
 *: for a supported Astro version with no customer
 *    `cache.provider`, the adapter resolves the Amplify provider module and
 *    sets it as `config.cache.provider`.
 *  - Provider-module bundling into the Compute_Output_Directory via
 *    `ComputeGenerator`: given an SSR server build whose
 *    output embeds the Amplify provider module (as Astro would emit it under
 *    `cache.provider.entrypoint`), the generator packages it into
 *    `compute/<name>/`.
 *
 * Environment note — testing approach
 * -----------------------------------
 * R18 describes scaffolding a *real* Astro (>= 7.0.0) app and running a full
 * `astro build`. That is intentionally NOT done here because:
 *   1. The Astro installed in this workspace is 5.x, which predates the stable
 *      Cache Provider API (`config.cache.provider`, `Astro.cache`,
 *      `astro/cache/provider-utils`). The ISR fixture declares `astro@^7`, but
 *      that version is not installable/runnable in this environment, so a real
 *      build cannot exercise the provider contract.
 *   2. The provider runtime module ships as `.ts` in the working tree (the
 *      `.js` artifact only exists after `npm run build`).
 *
 * Instead we validate the integration *wiring* deterministically:
 *   - Drive the actual `amplifyAdapter()` `astro:config:done` hook with a config
 *     rooted at a synthetic app, pinning the detected Astro version at the
 *     `detectAstroVersion` module boundary (so the hook sees >= 7.0.0 without a
 *     real Astro 7 install), and assert the resolved config reflects the Amplify
 *     provider.
 *   - Run `ComputeGenerator` against a synthetic `dist/server` output that
 *     embeds the provider module (as Astro's bundler would), and assert the
 *     module lands in the Compute_Output_Directory.
 *
 * This is robust in this environment and exercises the real adapter code paths
 * (version detection, eligibility, entrypoint resolution, config mutation, and
 * the compute trace-and-copy pass). The full real-build flow is covered by the
 * E2E suite where a supported runtime is available.
 *
 * Build-pipeline tests that run esbuild / proxy bundling are gated behind
 * `TEST_INTEGRATION=true` (the `test:integration` npm script) to keep the
 * default unit run fast.
 */

const SUPPORTED_VERSION = "7.0.0";
const UNSUPPORTED_VERSION = "5.0.0";
const RUN_INTEGRATION = process.env.TEST_INTEGRATION === "true";

const { detectAstroVersionMock } = vi.hoisted(() => ({
  detectAstroVersionMock: vi.fn(() => "unknown"),
}));

// Version detection resolves `astro/package.json` through the adapter's own
// peer dependency, so it cannot be steered by scaffolding a fake package under
// the app root; it is pinned at the module boundary instead.
vi.mock("../src/adapter/astro_version", () => ({
  UNKNOWN_ASTRO_VERSION: "unknown",
  detectAstroVersion: detectAstroVersionMock,
}));

/** Pins the Astro version the adapter detects for the current test. */
function useAstroVersion(version: string): void {
  detectAstroVersionMock.mockReturnValue(version);
}

/** Creates a throwaway temp directory and returns its absolute path. */
function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Scaffolds a minimal "app root" with just a package.json. */
function scaffoldAppRoot(): string {
  const appRoot = makeTmpDir("astro-cache-prov-cfg-");
  fs.writeFileSync(
    path.join(appRoot, "package.json"),
    JSON.stringify({ name: "test-app", private: true, type: "module" }),
  );
  return appRoot;
}

/**
 * Builds the resolved-config object Astro passes to `astro:config:done`,
 * rooted at `appRoot`.
 */
function makeAstroConfig(appRoot: string): Record<string, any> {
  return {
    root: pathToFileURL(appRoot + path.sep),
    outDir: pathToFileURL(path.join(appRoot, "dist") + path.sep),
    base: "/",
    trailingSlash: "ignore",
  };
}

/** Invokes the integration's `astro:config:done` hook against `config`. */
function runConfigDoneHook(config: Record<string, any>): void {
  const integration = amplifyAdapter();
  const hook = integration.hooks["astro:config:done"] as (args: {
    config: Record<string, any>;
    setAdapter: (a: unknown) => void;
  }) => void;
  hook({ config, setAdapter: vi.fn() });
}

describe("integration-cache-provider: provider configuration (astro:config:done wiring)", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of createdDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ships the Amplify cache provider runtime module in the source tree", () => {
    // Ground the wiring assertions in reality: the module the entrypoint
    // resolves to is a real file in the package (as `.ts` in the working tree,
    // `.js` after build).
    const sourceModule = fileURLToPath(
      new URL("../src/runtime/amplify-cache-provider.ts", import.meta.url),
    );
    expect(fs.existsSync(sourceModule)).toBe(true);
  });

  it("sets config.cache.provider to the Amplify provider for a supported version with no customer provider", () => {
    // The runtime module ships as `.ts`, so stub resolution to a deterministic
    // `amplify-cache-provider.js` path (mirrors cache_provider_config.test.ts).
    vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
      String(candidate).endsWith(CACHE_PROVIDER_FILENAME),
    );

    useAstroVersion(SUPPORTED_VERSION);
    const appRoot = scaffoldAppRoot();
    createdDirs.push(appRoot);
    const config = makeAstroConfig(appRoot);

    runConfigDoneHook(config);

    // The resolved config reflects the Amplify provider as cache.provider.
    expect(config.cache).toBeDefined();
    expect(config.cache.provider).toBeDefined();

    const provider = config.cache.provider;
    // entrypoint resolves to the Amplify provider runtime module.
    expect(typeof provider.entrypoint).toBe("string");
    expect(provider.entrypoint.length).toBeGreaterThan(0);
    expect(provider.entrypoint.endsWith(CACHE_PROVIDER_FILENAME)).toBe(true);
    // It is the Amplify CDN-style provider, not Astro's built-in memoryCache.
    expect(provider.entrypoint).not.toMatch(/memoryCache/i);
    expect(provider.config).toBeTypeOf("object");

    // The wired value matches what the build-time helper produces for an
    // equivalent provider-less config, confirming it is the Amplify provider
    // config. Computed from a fresh config because the helper treats an
    // already-set provider as a customer provider and would return undefined.
    expect(provider).toEqual(
      buildAmplifyCacheProviderConfig({}, SUPPORTED_VERSION),
    );
  });

  it("does not configure cache.provider for an unsupported Astro version", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
      String(candidate).endsWith(CACHE_PROVIDER_FILENAME),
    );

    useAstroVersion(UNSUPPORTED_VERSION);
    const appRoot = scaffoldAppRoot();
    createdDirs.push(appRoot);
    const config = makeAstroConfig(appRoot);

    runConfigDoneHook(config);

    expect(config.cache?.provider).toBeUndefined();
  });

  it("does not override a pre-existing customer cache.provider", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
      String(candidate).endsWith(CACHE_PROVIDER_FILENAME),
    );

    useAstroVersion(SUPPORTED_VERSION);
    const appRoot = scaffoldAppRoot();
    createdDirs.push(appRoot);
    const customerProvider = {
      name: "customer-provider",
      entrypoint: "./c.js",
    };
    const config = makeAstroConfig(appRoot);
    config.cache = { provider: customerProvider };

    runConfigDoneHook(config);

    // Untouched — same reference, still the customer's provider.
    expect(config.cache.provider).toBe(customerProvider);
  });

  it("warns that Amplify ISR is disabled when a customer cache.provider is set on a supported version", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
      String(candidate).endsWith(CACHE_PROVIDER_FILENAME),
    );
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    useAstroVersion(SUPPORTED_VERSION);
    const appRoot = scaffoldAppRoot();
    createdDirs.push(appRoot);
    const config = makeAstroConfig(appRoot);
    config.cache = { provider: "./memory-or-custom.js" };

    runConfigDoneHook(config);

    const warned = logSpy.mock.calls.some((call) =>
      /custom cache\.provider is configured/i.test(String(call[0])),
    );
    expect(warned).toBe(true);
  });

  it("does not warn about a custom provider on an unsupported version (no ISR expected anyway)", () => {
    vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
      String(candidate).endsWith(CACHE_PROVIDER_FILENAME),
    );
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    useAstroVersion(UNSUPPORTED_VERSION);
    const appRoot = scaffoldAppRoot();
    createdDirs.push(appRoot);
    const config = makeAstroConfig(appRoot);
    config.cache = { provider: "./custom.js" };

    runConfigDoneHook(config);

    const warned = logSpy.mock.calls.some((call) =>
      /custom cache\.provider is configured/i.test(String(call[0])),
    );
    expect(warned).toBe(false);
  });
});

describe.skipIf(!RUN_INTEGRATION)(
  "integration-cache-provider: provider bundling into compute output (ComputeGenerator)",
  () => {
    const createdDirs: string[] = [];

    afterEach(() => {
      for (const dir of createdDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    /**
     * Scaffolds an `appRoot/dist/server` SSR build that embeds the Amplify cache
     * provider module the way Astro emits it when `cache.provider.entrypoint`
     * is set: a hashed chunk under `server/chunks/`, imported by `entry.mjs`.
     * Only relative imports are used so the generator's dependency scan copies
     * no node_modules.
     */
    function scaffoldServerBuildWithProvider(): {
      appRoot: string;
      amplifyDir: string;
      providerChunkName: string;
    } {
      const appRoot = makeTmpDir("astro-cache-prov-bundle-");
      createdDirs.push(appRoot);

      const serverDir = path.join(appRoot, "dist", "server");
      const chunksDir = path.join(serverDir, "chunks");
      fs.mkdirSync(chunksDir, { recursive: true });

      const providerChunkName = "amplify-cache-provider.Bx7Yk2Qd.mjs";
      fs.writeFileSync(
        path.join(chunksDir, providerChunkName),
        [
          "// Amplify cache provider module, bundled by Astro from",
          "// config.cache.provider.entrypoint.",
          "export const __AMPLIFY_CACHE_PROVIDER__ = true;",
          "export default function amplifyCacheProvider() {",
          '  return { name: "amplify-cache-provider" };',
          "}",
          "",
        ].join("\n"),
      );

      fs.writeFileSync(
        path.join(serverDir, "entry.mjs"),
        [
          `import amplifyCacheProvider from "./chunks/${providerChunkName}";`,
          "export const handler = async () =>",
          '  new Response("ok", { status: 200 });',
          "export { amplifyCacheProvider };",
          "",
        ].join("\n"),
      );

      const amplifyDir = path.join(appRoot, ".amplify");
      fs.mkdirSync(amplifyDir, { recursive: true });

      return { appRoot, amplifyDir, providerChunkName };
    }

    function makeHybridBuildOutput(): import("../src/types/astro_types").AstroBuildOutput {
      return {
        buildMode: "hybrid",
        pages: {},
        ssrRoutes: {
          "/products/[id]": {
            path: "/products/[id]",
            isDynamic: true,
            entrypoint: "server/entry.mjs",
            patternRegex: "^\\/products\\/([^/]+?)\\/?$",
            type: "page",
          },
        },
        staticAssets: [],
        clientScripts: [],
        astroVersion: SUPPORTED_VERSION,
        trailingSlash: "ignore",
        basePath: "",
      };
    }

    it("packages the Amplify provider module into compute/<name>/ for an SSR build", async () => {
      const { ComputeGenerator } =
        await import("../src/adapter/compute_generator");
      const { appRoot, amplifyDir, providerChunkName } =
        scaffoldServerBuildWithProvider();

      const computeName = "default";
      const generator = new ComputeGenerator(appRoot, amplifyDir, computeName);
      await generator.generateCompute(makeHybridBuildOutput());

      const computeDir = path.join(amplifyDir, "compute", computeName);

      // Lambda entrypoint + server runtime are present.
      expect(fs.existsSync(path.join(computeDir, "index.js"))).toBe(true);
      expect(fs.existsSync(path.join(computeDir, "server", "entry.mjs"))).toBe(
        true,
      );

      // The Amplify provider module Astro bundled into the SSR output is packaged
      // into the Compute_Output_Directory.
      const bundledProvider = path.join(
        computeDir,
        "server",
        "chunks",
        providerChunkName,
      );
      expect(fs.existsSync(bundledProvider)).toBe(true);

      const bundledContents = fs.readFileSync(bundledProvider, "utf-8");
      expect(bundledContents).toContain("__AMPLIFY_CACHE_PROVIDER__");
    });
  },
);

/**
 * A customer `cache.provider` is never overridden.
 *
 * This is the fixture-oriented variant of the non-override assertion. Where the
 * earlier `astro:config:done` wiring block sanity-checks non-override with an
 * inline provider, this block:
 *   - Anchors the scenario in the real custom-provider fixture
 *     (`test/fixtures/cache-custom-provider-app/`): it asserts
 *     the fixture's `astro.config.mjs` and `custom-cache-provider.mjs` exist and
 *     that the fixture module is a genuine *customer* CDN-style provider (a
 *     unique name, `setHeaders`/`invalidate`, no `onRequest`) distinct from the
 *     Amplify provider.
 *   - Reconstructs the exact `cache.provider` object the fixture declares
 *     (`{ entrypoint, config }`, with `entrypoint` pointed at the real fixture
 *     module) and drives the real `amplifyAdapter()` `astro:config:done` hook.
 *   - Asserts the adapter leaves `cache.provider` byte-for-byte unchanged across
 *     every supported version (same reference AND structurally identical to a
 *     pre-hook deep clone — no field added, removed, or rewritten to the Amplify
 *     entrypoint), and that sibling `cache` fields are preserved.
 *   - Cross-checks the build-time helper directly: `buildAmplifyCacheProviderConfig`
 *     returns `undefined` whenever a customer provider is present, for every
 *     supported version.
 *
 * As with the wiring tests above (a runnable Astro 7 install is not
 * available here): the supported version is pinned at the `detectAstroVersion`
 * module boundary, and the real adapter code paths (eligibility, non-override)
 * are exercised. These config-wiring assertions need no build pipeline, so they
 * run ungated. Notably, no `fs.existsSync` stub is installed: a correct adapter
 * short-circuits on the pre-existing provider and never attempts to resolve the
 * Amplify provider module, which these tests implicitly confirm.
 */

const CUSTOM_PROVIDER_FIXTURE_DIR = fileURLToPath(
  new URL("./fixtures/cache-custom-provider-app", import.meta.url),
);
const SUPPORTED_VERSIONS = ["7.0.0", "7.1.4", "8.0.0"];

/**
 * Reconstructs the `cache.provider` object the custom-provider fixture declares
 * in its `astro.config.mjs`, with `entrypoint` anchored to the real fixture
 * module on disk. A fresh object is returned on each call so per-test mutation
 * checks are independent.
 */
function makeFixtureCustomerProvider(): {
  entrypoint: string;
  config: Record<string, unknown>;
} {
  return {
    entrypoint: path.join(
      CUSTOM_PROVIDER_FIXTURE_DIR,
      "custom-cache-provider.mjs",
    ),
    config: {},
  };
}

describe("integration-cache-provider: customer provider not overridden (fixture)", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of createdDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ships the custom-provider fixture (astro.config.mjs + custom-cache-provider.mjs)", () => {
    expect(
      fs.existsSync(path.join(CUSTOM_PROVIDER_FIXTURE_DIR, "astro.config.mjs")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(CUSTOM_PROVIDER_FIXTURE_DIR, "custom-cache-provider.mjs"),
      ),
    ).toBe(true);
  });

  it("fixture module is a genuine customer CDN-style provider, distinct from the Amplify provider", async () => {
    const mod = await import(
      pathToFileURL(
        path.join(CUSTOM_PROVIDER_FIXTURE_DIR, "custom-cache-provider.mjs"),
      ).href
    );
    expect(typeof mod.default).toBe("function");

    const provider = mod.default();
    expect(typeof provider.name).toBe("string");
    expect(provider.name.length).toBeGreaterThan(0);
    // It is the customer's provider, not Amplify's.
    expect(provider.name).not.toBe("amplify-cache-provider");
    // CDN-style contract: setHeaders + invalidate, no onRequest.
    expect(typeof provider.setHeaders).toBe("function");
    expect(typeof provider.invalidate).toBe("function");
    expect(provider.onRequest).toBeUndefined();
  });

  it.each(SUPPORTED_VERSIONS)(
    "leaves the fixture's cache.provider byte-for-byte unchanged on supported version %s",
    (version) => {
      useAstroVersion(version);
      const appRoot = scaffoldAppRoot();
      createdDirs.push(appRoot);

      const customerProvider = makeFixtureCustomerProvider();
      const config = makeAstroConfig(appRoot);
      config.cache = { provider: customerProvider };

      // Snapshot the provider's structure before the hook runs.
      const before = structuredClone(customerProvider);

      runConfigDoneHook(config);

      // Same reference — not replaced.
      expect(config.cache.provider).toBe(customerProvider);
      // Structurally identical — no field added, removed, or rewritten
      // (in particular, the entrypoint was NOT repointed at the Amplify module).
      expect(config.cache.provider).toEqual(before);
      expect(config.cache.provider.entrypoint).toBe(before.entrypoint);
      expect(
        config.cache.provider.entrypoint.endsWith(CACHE_PROVIDER_FILENAME),
      ).toBe(false);
    },
  );

  it("preserves sibling cache.* config alongside the customer provider", () => {
    useAstroVersion(SUPPORTED_VERSION);
    const appRoot = scaffoldAppRoot();
    createdDirs.push(appRoot);

    const customerProvider = makeFixtureCustomerProvider();
    const config = makeAstroConfig(appRoot);
    // A sibling cache field the adapter must not disturb.
    config.cache = { provider: customerProvider, base: "/_custom_cache" };

    runConfigDoneHook(config);

    expect(config.cache.provider).toBe(customerProvider);
    expect(config.cache.base).toBe("/_custom_cache");
  });

  it.each(SUPPORTED_VERSIONS)(
    "buildAmplifyCacheProviderConfig returns undefined when a customer provider is present on supported version %s",
    (version) => {
      const config = { cache: { provider: makeFixtureCustomerProvider() } };
      expect(buildAmplifyCacheProviderConfig(config, version)).toBeUndefined();
    },
  );
});

/**
 * A static-only build does not require the Amplify provider module and
 * wires no runtime cache behavior.
 *
 * For a static-only build (`output: "static"`, all routes prerendered, no SSR
 * routes), `ComputeGenerator.generateCompute` short-circuits to
 * `createStubServerEntry` (see compute_generator.ts): it emits the Lambda
 * entrypoint plus a stub `server/entry.mjs` and returns early — it never bundles
 * the Astro server runtime, so the Amplify cache provider runtime module is not
 * required in, and is absent from, the compute output. No SSR runtime
 * runs, so no cache-provider behavior is wired at runtime.
 *
 * As with the SSR block above, the ComputeGenerator-based portion runs
 * esbuild (via `createEntrypoint` → proxy-entrypoint bundling), so it is gated
 * behind `TEST_INTEGRATION=true`. The fixture-grounding assertions (the
 * static-only fixture is genuinely `output: "static"` on a supported Astro
 * version) need no build pipeline and run ungated.
 */

const STATIC_FIXTURE_DIR = fileURLToPath(
  new URL("./fixtures/cache-static-app", import.meta.url),
);

describe("integration-cache-provider: static-only fixture is static", () => {
  it('ships a static-only fixture declaring output: "static" on a supported Astro version', () => {
    const configPath = path.join(STATIC_FIXTURE_DIR, "astro.config.mjs");
    const pkgPath = path.join(STATIC_FIXTURE_DIR, "package.json");
    expect(fs.existsSync(configPath)).toBe(true);
    expect(fs.existsSync(pkgPath)).toBe(true);

    // The fixture is a genuine static-only build (all routes prerendered).
    const configSource = fs.readFileSync(configPath, "utf-8");
    expect(configSource).toMatch(/output:\s*["']static["']/);

    // It targets a supported Astro version (>= 7.0.0), so eligibility is not
    // the reason the provider is absent — the static build mode is.
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    expect(pkg.dependencies?.astro).toMatch(/7/);
  });
});

describe.skipIf(!RUN_INTEGRATION)(
  "integration-cache-provider: static-only build omits the provider from compute output (ComputeGenerator)",
  () => {
    const createdDirs: string[] = [];

    afterEach(() => {
      for (const dir of createdDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    /** A static-only build output: no SSR routes, buildMode "static". */
    function makeStaticBuildOutput(): import("../src/types/astro_types").AstroBuildOutput {
      return {
        buildMode: "static",
        pages: {
          "/": {
            path: "/",
            isStatic: true,
            isDynamic: false,
            htmlPath: "index.html",
          },
        },
        ssrRoutes: {},
        staticAssets: [],
        clientScripts: [],
        astroVersion: SUPPORTED_VERSION,
        trailingSlash: "ignore",
        basePath: "",
      };
    }

    /** Recursively collects every file path under `dir`. */
    function collectFiles(dir: string): string[] {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectFiles(full));
        else out.push(full);
      }
      return out;
    }

    it("emits only the stub server entry and no Amplify provider module for a static-only build", async () => {
      const { ComputeGenerator } =
        await import("../src/adapter/compute_generator");

      const appRoot = makeTmpDir("astro-cache-static-approot-");
      const amplifyDir = makeTmpDir("astro-cache-static-amplify-");
      createdDirs.push(appRoot, amplifyDir);

      const computeName = "default";
      const generator = new ComputeGenerator(appRoot, amplifyDir, computeName);
      await generator.generateCompute(makeStaticBuildOutput());

      const computeDir = path.join(amplifyDir, "compute", computeName);

      // Lambda entrypoint is present.
      expect(fs.existsSync(path.join(computeDir, "index.js"))).toBe(true);

      // server/entry.mjs exists and IS the stub — no SSR runtime, so no
      // runtime cache-provider behavior is wired. Per
      // compute_generator.ts, static builds short-circuit to
      // createStubServerEntry.
      const serverEntry = path.join(computeDir, "server", "entry.mjs");
      expect(fs.existsSync(serverEntry)).toBe(true);
      const stubContents = fs.readFileSync(serverEntry, "utf-8");
      expect(stubContents).toContain("Stub server entry for static builds");
      // The stub does not reference the Amplify cache provider module.
      expect(stubContents).not.toMatch(/amplify-cache-provider/i);

      // No provider chunk is bundled under server/ (the server runtime is never
      // bundled for a static build), so the Amplify provider module is not
      // required in the compute output.
      const serverChunksDir = path.join(computeDir, "server", "chunks");
      expect(fs.existsSync(serverChunksDir)).toBe(false);

      // Defensively, no file under server/ references the provider module.
      const serverDir = path.join(computeDir, "server");
      for (const file of collectFiles(serverDir)) {
        expect(fs.readFileSync(file, "utf-8")).not.toMatch(
          /amplify-cache-provider/i,
        );
      }
    });
  },
);

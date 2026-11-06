import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fc from "fast-check";
import fs from "node:fs";
import {
  buildAmplifyCacheProviderConfig,
  hasCustomerCacheProvider,
  isCacheProviderSupported,
  CACHE_PROVIDER_FILENAME,
} from "../../src/adapter/cache_provider_config";

/**
 * Provider configuration eligibility
 *
 * For any resolved Astro config and version string,
 * `buildAmplifyCacheProviderConfig(config, version)` SHALL return a
 * `CacheProviderConfig` (whose `entrypoint` resolves to the Amplify provider
 * module and whose `config` field is present) if and only if the version is
 * `>= 7.0.0` AND the config has no existing `cache.provider`; in every other
 * case it SHALL return `undefined`, and it SHALL never replace or mutate an
 * existing `cache.provider`.
 */

// --- Version arbitraries: cover >= and < 7.0.0, prerelease, build metadata,
//     prefixed, major.minor-only, and unparseable strings. ---

const numericVersion = fc
  .tuple(
    fc.integer({ min: 0, max: 12 }),
    fc.integer({ min: 0, max: 20 }),
    fc.integer({ min: 0, max: 20 }),
  )
  .map(([maj, min, pat]) => `${maj}.${min}.${pat}`);

const prereleaseVersion = fc
  .tuple(
    fc.integer({ min: 0, max: 12 }),
    fc.integer({ min: 0, max: 20 }),
    fc.integer({ min: 0, max: 20 }),
    fc.constantFrom("beta.1", "rc.2", "canary.3", "alpha"),
  )
  .map(([maj, min, pat, pre]) => `${maj}.${min}.${pat}-${pre}`);

const buildMetaVersion = fc
  .tuple(
    fc.integer({ min: 0, max: 12 }),
    fc.integer({ min: 0, max: 20 }),
    fc.integer({ min: 0, max: 20 }),
    fc.constantFrom("build.5", "sha.abcdef", "20240101"),
  )
  .map(([maj, min, pat, meta]) => `${maj}.${min}.${pat}+${meta}`);

const majorMinorOnly = fc
  .tuple(fc.integer({ min: 0, max: 12 }), fc.integer({ min: 0, max: 20 }))
  .map(([maj, min]) => `${maj}.${min}`);

const prefixedVersion = fc
  .tuple(
    fc.constantFrom("v", "="),
    fc.integer({ min: 0, max: 12 }),
    fc.integer({ min: 0, max: 20 }),
    fc.integer({ min: 0, max: 20 }),
  )
  .map(([prefix, maj, min, pat]) => `${prefix}${maj}.${min}.${pat}`);

const unparseableVersion = fc.constantFrom(
  "",
  "   ",
  "not-a-version",
  "latest",
  "7",
  "7.x",
  "abc.def.ghi",
  "next",
);

const versionArb = fc.oneof(
  numericVersion,
  prereleaseVersion,
  buildMetaVersion,
  majorMinorOnly,
  prefixedVersion,
  unparseableVersion,
);

// --- Config arbitraries: with and without an existing cache.provider. ---

const providerValueArb = fc.oneof(
  fc.constant("./customer-provider.js"),
  fc.record({ entrypoint: fc.string(), config: fc.object() }),
  fc.constant({ name: "custom-provider" }),
  fc.integer(),
  fc.boolean(),
);

const configWithProvider = providerValueArb.map((provider) => ({
  cache: { provider },
}));

const configWithCacheNoProvider = fc.oneof(
  fc.constant<Record<string, any>>({ cache: {} }),
  fc.constant<Record<string, any>>({ cache: { provider: undefined } }),
  fc.constant<Record<string, any>>({ cache: { provider: null } }),
);

const configNoCache = fc.constant<Record<string, any>>({});

const configArb = fc.oneof(
  configWithProvider,
  configWithCacheNoProvider,
  configNoCache,
);

describe("Provider configuration eligibility", () => {
  beforeEach(() => {
    // Stub the provider-module resolution so eligible cases produce a
    // deterministic entrypoint without depending on the on-disk `.js` build
    // artifact (the runtime module ships as `.ts` in the working tree).
    vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
      String(candidate).endsWith(CACHE_PROVIDER_FILENAME),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns a config iff version >= 7.0.0 AND no existing provider, else undefined, and never mutates an existing provider", () => {
    fc.assert(
      fc.property(versionArb, configArb, (version, config) => {
        const expectedEligible =
          isCacheProviderSupported(version) &&
          !hasCustomerCacheProvider(config);

        const hadProvider = hasCustomerCacheProvider(config);
        const originalProvider = config.cache?.provider;
        const snapshot = hadProvider
          ? JSON.stringify(originalProvider)
          : undefined;

        const result = buildAmplifyCacheProviderConfig(config, version);

        if (expectedEligible) {
          expect(result).toBeDefined();
          expect(typeof result!.entrypoint).toBe("string");
          expect(result!.entrypoint.length).toBeGreaterThan(0);
          expect(result!.config).toBeDefined();
          expect(typeof result!.config).toBe("object");
        } else {
          expect(result).toBeUndefined();
        }

        // An existing customer-configured provider must never be replaced or
        // mutated by the build helper.
        if (hadProvider) {
          expect(config.cache.provider).toBe(originalProvider);
          expect(JSON.stringify(config.cache.provider)).toBe(snapshot);
        }
      }),
      { numRuns: 200 },
    );
  });
});

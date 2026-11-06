import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import {
  hasCustomerCacheProvider,
  isCacheProviderSupported,
  resolveCacheProviderEntrypoint,
  buildAmplifyCacheProviderConfig,
  CACHE_PROVIDER_FILENAME,
} from "../src/adapter/cache_provider_config";

/**
 * Unit tests for build-time cache provider detection and configuration.
 *
 * Covers:
 * - existing-customer-provider detection (skip)
 * - config built when none present
 * - skip for versions < 7.0.0 (incl. prerelease / missing-patch / unparseable edges)
 * - descriptive error when the provider module cannot be located
 * - no Runtime_Provider / memoryCache() is configured
 *
 * Requirements: 16.1, 16.2, 16.3, 16.4, 16.5, 6.3
 */

const SUPPORTED_VERSION = "7.0.0";

/**
 * Stub the provider-module resolution so eligible cases produce a deterministic
 * entrypoint without depending on the on-disk `.js` build artifact (the runtime
 * module ships as `.ts` in the working tree). Mirrors the pattern used in
 * test/properties/provider-eligibility.prop.test.ts.
 */
function stubModuleResolution(found: boolean): void {
  vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
    found ? String(candidate).endsWith(CACHE_PROVIDER_FILENAME) : false,
  );
}

describe("cache_provider_config", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("existing-customer-provider detection", () => {
    it("detects a configured cache.provider via hasCustomerCacheProvider", () => {
      expect(
        hasCustomerCacheProvider({ cache: { provider: "./custom.js" } }),
      ).toBe(true);
      expect(
        hasCustomerCacheProvider({ cache: { provider: { name: "custom" } } }),
      ).toBe(true);
    });

    it("treats absent / undefined / null provider as no customer provider", () => {
      expect(hasCustomerCacheProvider({})).toBe(false);
      expect(hasCustomerCacheProvider({ cache: {} })).toBe(false);
      expect(hasCustomerCacheProvider({ cache: { provider: undefined } })).toBe(
        false,
      );
      expect(hasCustomerCacheProvider({ cache: { provider: null } })).toBe(
        false,
      );
    });

    it("skips configuration (returns undefined) when a customer provider exists, even on a supported version", () => {
      stubModuleResolution(true);
      const config = { cache: { provider: "./customer-provider.js" } };

      const result = buildAmplifyCacheProviderConfig(config, SUPPORTED_VERSION);

      expect(result).toBeUndefined();
    });

    it("does not replace or mutate an existing customer provider", () => {
      stubModuleResolution(true);
      const provider = { name: "customer-provider", entrypoint: "./c.js" };
      const config = { cache: { provider } };

      buildAmplifyCacheProviderConfig(config, SUPPORTED_VERSION);

      expect(config.cache.provider).toBe(provider);
    });
  });

  describe("config built when none present", () => {
    beforeEach(() => {
      stubModuleResolution(true);
    });

    it("returns a CacheProviderConfig when version >= 7.0.0 and no customer provider", () => {
      const result = buildAmplifyCacheProviderConfig({}, SUPPORTED_VERSION);

      expect(result).toBeDefined();
      expect(typeof result!.entrypoint).toBe("string");
      expect(result!.entrypoint.length).toBeGreaterThan(0);
      expect(result!.entrypoint.endsWith(CACHE_PROVIDER_FILENAME)).toBe(true);
      expect(result!.config).toBeDefined();
      expect(typeof result!.config).toBe("object");
    });

    it("builds a config when cache exists but provider is unset", () => {
      const result = buildAmplifyCacheProviderConfig(
        { cache: {} },
        SUPPORTED_VERSION,
      );

      expect(result).toBeDefined();
      expect(result!.entrypoint.endsWith(CACHE_PROVIDER_FILENAME)).toBe(true);
    });

    it("builds a config for versions above 7.0.0 and for prerelease 7.x", () => {
      expect(buildAmplifyCacheProviderConfig({}, "7.1.4")).toBeDefined();
      expect(buildAmplifyCacheProviderConfig({}, "8.0.0")).toBeDefined();
      expect(buildAmplifyCacheProviderConfig({}, "7.0.0-beta.1")).toBeDefined();
    });
  });

  describe("skip for versions < 7.0.0", () => {
    beforeEach(() => {
      stubModuleResolution(true);
    });

    it("isCacheProviderSupported is false for versions below 7.0.0", () => {
      expect(isCacheProviderSupported("6.9.9")).toBe(false);
      expect(isCacheProviderSupported("6.0.0")).toBe(false);
      expect(isCacheProviderSupported("0.1.0")).toBe(false);
    });

    it("isCacheProviderSupported is true at and above 7.0.0", () => {
      expect(isCacheProviderSupported("7.0.0")).toBe(true);
      expect(isCacheProviderSupported("7.0.1")).toBe(true);
      expect(isCacheProviderSupported("8.2.0")).toBe(true);
    });

    it("treats a 6.x prerelease as unsupported", () => {
      expect(isCacheProviderSupported("6.9.0-beta.1")).toBe(false);
      expect(
        buildAmplifyCacheProviderConfig({}, "6.9.0-beta.1"),
      ).toBeUndefined();
    });

    it("treats a major.minor-only (missing-patch) version as 7.0.x for comparison", () => {
      // "7.0" parses to 7.0.0 -> supported; "6.9" parses to 6.9.0 -> unsupported.
      expect(isCacheProviderSupported("7.0")).toBe(true);
      expect(isCacheProviderSupported("6.9")).toBe(false);
      expect(buildAmplifyCacheProviderConfig({}, "6.9")).toBeUndefined();
    });

    it("treats unparseable version strings as unsupported", () => {
      for (const bad of ["", "   ", "latest", "next", "7.x", "abc.def.ghi"]) {
        expect(isCacheProviderSupported(bad)).toBe(false);
        expect(buildAmplifyCacheProviderConfig({}, bad)).toBeUndefined();
      }
    });

    it("returns undefined from buildAmplifyCacheProviderConfig for unsupported versions", () => {
      expect(buildAmplifyCacheProviderConfig({}, "6.9.9")).toBeUndefined();
    });
  });

  describe("descriptive error when provider module cannot be located", () => {
    beforeEach(() => {
      stubModuleResolution(false);
    });

    it("throws an error naming the missing module from resolveCacheProviderEntrypoint", () => {
      expect(() => resolveCacheProviderEntrypoint()).toThrow(
        CACHE_PROVIDER_FILENAME,
      );
    });

    it("includes the searched candidate paths in the error message", () => {
      expect(() => resolveCacheProviderEntrypoint()).toThrow(/Searched:/);
    });

    it("propagates the descriptive error through buildAmplifyCacheProviderConfig when eligible", () => {
      expect(() =>
        buildAmplifyCacheProviderConfig({}, SUPPORTED_VERSION),
      ).toThrow(CACHE_PROVIDER_FILENAME);
    });

    it("does not attempt resolution (no throw) when ineligible", () => {
      // Unsupported version short-circuits before resolution.
      expect(buildAmplifyCacheProviderConfig({}, "6.0.0")).toBeUndefined();
      // Existing customer provider short-circuits before resolution.
      expect(
        buildAmplifyCacheProviderConfig(
          { cache: { provider: "./c.js" } },
          SUPPORTED_VERSION,
        ),
      ).toBeUndefined();
    });
  });

  describe("no Runtime_Provider / memoryCache() configured", () => {
    beforeEach(() => {
      stubModuleResolution(true);
    });

    it("points the entrypoint at the Amplify CDN-style provider module, not memoryCache", () => {
      const result = buildAmplifyCacheProviderConfig({}, SUPPORTED_VERSION);

      expect(result).toBeDefined();
      expect(result!.entrypoint.endsWith(CACHE_PROVIDER_FILENAME)).toBe(true);
      expect(result!.entrypoint).not.toMatch(/memoryCache/i);
    });

    it("never produces a config that references a runtime memory cache provider", () => {
      const result = buildAmplifyCacheProviderConfig({}, SUPPORTED_VERSION);

      const serialized = JSON.stringify(result);
      expect(serialized).not.toMatch(/memoryCache/i);
      expect(serialized).not.toMatch(/Runtime_Provider/i);
    });
  });
});

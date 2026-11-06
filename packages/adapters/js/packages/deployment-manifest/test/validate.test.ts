import { describe, it, expect } from "vitest";
import { validateHostingManifest } from "../src/validate.js";
import type { HostingManifest, ManagedCompute } from "../src/types.js";

/**
 */

// --- Helpers ---

function minimalValidManifest() {
  return {
    version: 1,
    routes: [
      {
        source: "/",
        fallback: { kind: "static" },
      },
    ],
    compute: {
      default: {
        runtime: "NodeJs-24.x",
        directory: "dist",
        entrypoint: "index.js",
      },
    },
    staticAssets: "public",
  };
}

const taskEightCompute: ManagedCompute = {
  runtime: "NodeJs-24.x",
  directory: "compute/default",
  entrypoint: "index.js",
};

function manifestWithStaticFallback(): HostingManifest {
  return {
    version: 1,
    routes: [{ source: "/", fallback: { kind: "static" } }],
    compute: { default: taskEightCompute },
    staticAssets: "static",
  };
}

// --- Property 1: Valid manifests are accepted ---

describe("validateHostingManifest - valid manifests (Property 1)", () => {
  it("accepts a minimal valid manifest with only required fields", () => {
    const manifest = minimalValidManifest();
    const result = validateHostingManifest(manifest);
    expect(result).toEqual(manifest);
  });

  it("accepts a manifest with all optional fields (imageSettings, middleware, conditions, lifecycle)", () => {
    const manifest = {
      version: 1,
      routes: [
        {
          source: "/api/*",
          target: { kind: "compute", computeName: "default" },
          condition: {
            operationType: "Header",
            key: "x-custom",
            value: "true",
            operation: "Eq",
          },
          lifecycle: "preCache",
          statusCode: 200,
          headers: { "x-powered-by": "amplify" },
          fallback: { kind: "static", cacheControl: "max-age=3600" },
        },
      ],
      compute: {
        default: {
          runtime: "NodeJs-24.x",
          directory: "dist",
          entrypoint: "server.js",
        },
        middleware: {
          runtime: "NodeJs-24.x",
          directory: "middleware",
          entrypoint: "index.js",
        },
      },
      staticAssets: "public",
      imageSettings: {
        sizes: [640, 1280],
        domains: ["example.com"],
        remotePatterns: [{ hostname: "cdn.example.com", protocol: "https" }],
        formats: ["webp", "avif"],
        minimumCacheTTL: 60,
        dangerouslyAllowSVG: false,
      },
      middleware: {
        preCache: {
          computeName: "middleware",
          matcher: [{ source: "/(.*)" }],
          includeBody: false,
        },
      },
    };
    const result = validateHostingManifest(manifest);
    expect(result).toEqual(manifest);
  });

  describe("route target types", () => {
    it("accepts static route target", () => {
      const manifest = minimalValidManifest();
      manifest.routes[0].fallback = {
        kind: "static",
        cacheControl: "no-cache",
      };
      expect(validateHostingManifest(manifest)).toEqual(manifest);
    });

    it("accepts compute route target", () => {
      const manifest = minimalValidManifest();
      manifest.routes[0].fallback = {
        kind: "compute",
        computeName: "default",
      } as any;
      expect(validateHostingManifest(manifest)).toEqual(manifest);
    });

    it("accepts redirect route target", () => {
      const manifest = minimalValidManifest();
      manifest.routes[0].fallback = {
        kind: "redirect",
        statusCode: 301,
        targetUri: "/new-path",
      } as any;
      expect(validateHostingManifest(manifest)).toEqual(manifest);
    });

    it("accepts rewrite route target", () => {
      const manifest = minimalValidManifest();
      manifest.routes[0].fallback = {
        kind: "rewrite",
        targetUri: "/internal-path",
      } as any;
      expect(validateHostingManifest(manifest)).toEqual(manifest);
    });

    it("accepts imageOptimization route target", () => {
      const manifest = minimalValidManifest();
      manifest.routes[0].fallback = {
        kind: "imageOptimization",
        cacheControl: "max-age=86400",
      } as any;
      expect(validateHostingManifest(manifest)).toEqual(manifest);
    });
  });

  it("accepts manifest with nested logic conditions (and/or)", () => {
    const manifest = minimalValidManifest();
    (manifest.routes[0] as any).condition = {
      and: [
        {
          operationType: "Path",
          key: "path",
          value: "/api",
          operation: "StartsWith",
        },
        {
          or: [
            {
              operationType: "Header",
              key: "x-auth",
              value: "valid",
              operation: "Eq",
            },
            {
              operationType: "Query",
              key: "token",
              value: "",
              operation: "Missing",
            },
          ],
        },
      ],
    };
    expect(validateHostingManifest(manifest)).toEqual(manifest);
  });

  it("accepts manifest with CustomerProvidedCompute", () => {
    const manifest = {
      version: 1,
      routes: [{ source: "/", fallback: { kind: "static" } }],
      compute: {
        custom: {
          type: "lambda",
          arn: "arn:aws:lambda:us-east-1:123:function:my-fn",
        },
      },
      staticAssets: "assets",
    };
    expect(validateHostingManifest(manifest)).toEqual(manifest);
  });
});

describe("validateHostingManifest - compute reference integrity", () => {
  it("accepts a valid single-compute manifest", () => {
    const manifest = manifestWithStaticFallback();
    manifest.routes[0].target = {
      kind: "compute",
      computeName: "default",
    };

    expect(validateHostingManifest(manifest)).toEqual(manifest);
  });

  it("accepts a valid manifest with static and compute routes", () => {
    const manifest = manifestWithStaticFallback();
    manifest.routes.push({
      source: "/api/*",
      fallback: { kind: "compute", computeName: "default" },
    });

    expect(validateHostingManifest(manifest)).toEqual(manifest);
  });

  it("accepts a valid manifest with two compute entries", () => {
    const manifest = manifestWithStaticFallback();
    manifest.compute.middleware = {
      ...taskEightCompute,
      directory: "compute/middleware",
    };
    manifest.middleware = {
      preCache: {
        computeName: "middleware",
        matcher: [{ source: "/(.*)" }],
        includeBody: false,
      },
    };

    expect(validateHostingManifest(manifest)).toEqual(manifest);
  });

  it("rejects a dangling route target compute reference", () => {
    const manifest = manifestWithStaticFallback();
    manifest.routes[0].target = {
      kind: "compute",
      computeName: "missing-target",
    };

    expect(() => validateHostingManifest(manifest)).toThrow(
      'Generated hosting manifest is invalid: route "/" target: computeName "missing-target" does not exist in manifest.compute',
    );
  });

  it("rejects a dangling route fallback compute reference", () => {
    const manifest = manifestWithStaticFallback();
    manifest.routes[0].fallback = {
      kind: "compute",
      computeName: "missing-fallback",
    };

    expect(() => validateHostingManifest(manifest)).toThrow(
      'Generated hosting manifest is invalid: route "/" fallback: computeName "missing-fallback" does not exist in manifest.compute',
    );
  });

  it("rejects a dangling middleware compute reference", () => {
    const manifest = manifestWithStaticFallback();
    manifest.middleware = {
      preCache: {
        computeName: "missing-middleware",
        matcher: [{ source: "/(.*)" }],
        includeBody: false,
      },
    };

    expect(() => validateHostingManifest(manifest)).toThrow(
      'Generated hosting manifest is invalid: middleware: computeName "missing-middleware" does not exist in manifest.compute',
    );
  });
});

// --- Property 2: Invalid manifests are rejected ---

describe("validateHostingManifest - invalid manifests (Property 2)", () => {
  describe("missing required fields", () => {
    it("rejects manifest missing 'version'", () => {
      const manifest = minimalValidManifest();
      delete (manifest as any).version;
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
      expect(() => validateHostingManifest(manifest)).toThrow("version");
    });

    it("rejects manifest missing 'routes'", () => {
      const manifest = minimalValidManifest();
      delete (manifest as any).routes;
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
      expect(() => validateHostingManifest(manifest)).toThrow("routes");
    });

    it("rejects manifest missing 'compute'", () => {
      const manifest = minimalValidManifest();
      delete (manifest as any).compute;
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
      expect(() => validateHostingManifest(manifest)).toThrow("compute");
    });

    it("rejects manifest missing 'staticAssets'", () => {
      const manifest = minimalValidManifest();
      delete (manifest as any).staticAssets;
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
      expect(() => validateHostingManifest(manifest)).toThrow("staticAssets");
    });
  });

  describe("wrong types for fields", () => {
    it("rejects string where integer expected for 'version'", () => {
      const manifest = minimalValidManifest();
      (manifest as any).version = "one";
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
      expect(() => validateHostingManifest(manifest)).toThrow("/version");
    });

    it("rejects number where string expected for 'staticAssets'", () => {
      const manifest = minimalValidManifest();
      (manifest as any).staticAssets = 123;
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
      expect(() => validateHostingManifest(manifest)).toThrow("/staticAssets");
    });

    it("rejects string where array expected for 'routes'", () => {
      const manifest = minimalValidManifest();
      (manifest as any).routes = "not-an-array";
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
      expect(() => validateHostingManifest(manifest)).toThrow("/routes");
    });
  });

  describe("invalid enum values", () => {
    it("rejects invalid ComputeRuntime enum value", () => {
      const manifest = minimalValidManifest();
      (manifest.compute as any).default.runtime = "Python-3.12";
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
    });

    it("rejects invalid route target kind", () => {
      const manifest = minimalValidManifest();
      (manifest.routes[0] as any).fallback = { kind: "unknown-kind" };
      expect(() => validateHostingManifest(manifest)).toThrow(
        "Generated hosting manifest is invalid:",
      );
    });
  });

  describe("multiple errors and format", () => {
    it("reports multiple errors with semicolon-separated format (allErrors behavior)", () => {
      const manifest = {
        // missing version, routes, compute, staticAssets
      };
      try {
        validateHostingManifest(manifest);
        expect.fail("should have thrown");
      } catch (e: any) {
        // Should contain multiple errors separated by semicolons
        expect(e.message).toContain(";");
        expect(e.message).toMatch(/^Generated hosting manifest is invalid: /);
        // Should mention multiple missing required fields
        expect(e.message).toContain("version");
        expect(e.message).toContain("routes");
        expect(e.message).toContain("compute");
        expect(e.message).toContain("staticAssets");
      }
    });

    it("error message follows format: 'Generated hosting manifest is invalid: <path>: <message>; ...'", () => {
      const manifest = { version: "not-a-number" };
      try {
        validateHostingManifest(manifest);
        expect.fail("should have thrown");
      } catch (e: any) {
        // Format: "Generated hosting manifest is invalid: <path>: <message>; <path>: <message>"
        expect(e.message).toMatch(
          /^Generated hosting manifest is invalid: .+: .+/,
        );
        // Each error segment should have "path: message" format
        const detailsPart = e.message.replace(
          "Generated hosting manifest is invalid: ",
          "",
        );
        const segments = detailsPart.split("; ");
        for (const segment of segments) {
          // Each segment should match "<path>: <message>"
          expect(segment).toMatch(/.+: .+/);
        }
      }
    });
  });

  describe("unknown annotation keywords", () => {
    it("ignores unknown annotation keywords in the schema", () => {
      const manifest = minimalValidManifest();
      (manifest as any).middleware = {
        preCache: {
          computeName: "mw",
          matcher: [
            {
              source: "/(.*)",
              has: [{ headers: { "x-test": "value" } }],
            },
          ],
          includeBody: true,
        },
      };
      Object.assign(manifest.compute, {
        mw: {
          runtime: "NodeJs-24.x",
          directory: "middleware",
          entrypoint: "index.js",
        },
      });
      // Should not throw - unknown keywords in the schema are ignored by ajv
      const result = validateHostingManifest(manifest);
      expect(result).toEqual(manifest);
    });
  });
});

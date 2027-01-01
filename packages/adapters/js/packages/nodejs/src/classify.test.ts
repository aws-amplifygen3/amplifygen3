import { describe, expect, it } from "vitest";

import { classifyWorkload, WorkloadConfigurationError } from "./classify.js";
import type {
  ClassifyWorkloadInput,
  FrameworkBuildOutput,
  WorkloadClassification,
} from "./classify.js";
import type { InferenceResult } from "./infer-entrypoint.js";
import type { NormalizedServer } from "./types.js";

const NO_INFERENCE: InferenceResult = { kind: "none" };
const AMBIGUOUS_INFERENCE: InferenceResult = {
  kind: "ambiguous",
  candidates: ["server.js", "server.mjs"],
};

function declaredServer(
  computeName = "api",
  entrypoint = "api/server.js",
): NormalizedServer {
  return { computeName, entrypoint, routePrefixes: ["/api"], includePaths: [] };
}

function rootServer(
  computeName = "api",
  entrypoint = "api/server.js",
): NormalizedServer {
  return { ...declaredServer(computeName, entrypoint), routePrefixes: ["/"] };
}

function framework(hasServerCompute: boolean): FrameworkBuildOutput {
  return { name: "Next.js", hasServerCompute };
}

function classify(
  input: Partial<Omit<ClassifyWorkloadInput, "inference">> & {
    inference?: InferenceResult;
  },
): WorkloadClassification {
  const { inference = NO_INFERENCE, ...rest } = input;
  return classifyWorkload({
    framework: null,
    servers: [],
    hasStaticOrigin: false,
    inference: () => inference,
    ...rest,
  });
}

function expectAllowedWording(message: string): void {
  expect(message).not.toMatch(
    /\bv\d+\b|\bversion\b|\bphase\b|\bstaged?\b|not yet supported/i,
  );
}

describe("classifyWorkload supported workloads", () => {
  it("classifies one inferred server without a framework as standalone", () => {
    expect(
      classify({
        inference: {
          kind: "found",
          entrypoint: "server.mjs",
          moduleSystem: "esm",
        },
      }),
    ).toEqual({
      kind: "standalone-server",
      server: {
        computeName: "default",
        entrypoint: "server.mjs",
        routePrefixes: ["/"],
        includePaths: [],
      },
    });
  });

  it("classifies one declared server without a framework as standalone and preserves it", () => {
    const server = rootServer("backend", "src/backend.js");
    const result = classify({
      servers: [server],
      inference: AMBIGUOUS_INFERENCE,
    });

    expect(result).toEqual({ kind: "standalone-server", server });
    expect(result.kind === "standalone-server" && result.server).toBe(server);
  });

  it("never consults inference when servers are declared", () => {
    const server = rootServer();

    const result = classifyWorkload({
      framework: null,
      servers: [server],
      hasStaticOrigin: false,
      inference: () => {
        throw new Error("inference must not be consulted");
      },
    });

    expect(result).toEqual({ kind: "standalone-server", server });
  });

  it("classifies a framework-free declared server fronting static output as static with API", () => {
    const server = declaredServer();
    const result = classify({
      servers: [server],
      hasStaticOrigin: true,
      inference: AMBIGUOUS_INFERENCE,
    });

    expect(result).toEqual({
      kind: "static-with-api",
      framework: null,
      server,
    });
    expect(result.kind === "static-with-api" && result.server).toBe(server);
  });

  it("keeps a framework-free declaration standalone when no static output fronts it", () => {
    const server = rootServer();

    expect(classify({ servers: [server], hasStaticOrigin: false })).toEqual({
      kind: "standalone-server",
      server,
    });
    expect(classify({ servers: [server], hasStaticOrigin: true }).kind).toBe(
      "static-with-api",
    );
  });

  it("rejects narrowed route prefixes when no static origin serves the rest", () => {
    const server = declaredServer();

    expect(() =>
      classify({ servers: [server], hasStaticOrigin: false }),
    ).toThrow(WorkloadConfigurationError);
  });

  it("names both remedies when rejecting narrowed prefixes", () => {
    let message = "";
    try {
      classify({ servers: [declaredServer()], hasStaticOrigin: false });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('"/api"');
    expect(message).toContain("static directory");
    expect(message).toContain('remove "routes"');
  });

  it("accepts every spelling of the root prefix as owning all paths", () => {
    for (const prefix of ["/", "//"]) {
      const server = { ...declaredServer(), routePrefixes: [prefix] };

      expect(classify({ servers: [server], hasStaticOrigin: false }).kind).toBe(
        "standalone-server",
      );
    }
  });

  it("rejects static output without a declared server instead of dropping either", () => {
    const withStaticOrigin = {
      hasStaticOrigin: true,
      inference: {
        kind: "found" as const,
        entrypoint: "server.mjs",
        moduleSystem: "esm" as const,
      },
    };

    expect(() => classify(withStaticOrigin)).toThrow(
      WorkloadConfigurationError,
    );
    expect(classify({ ...withStaticOrigin, hasStaticOrigin: false }).kind).toBe(
      "standalone-server",
    );
  });

  it("names the remedy when rejecting inferred-plus-static", () => {
    let message = "";
    try {
      classify({
        hasStaticOrigin: true,
        inference: {
          kind: "found",
          entrypoint: "server.mjs",
          moduleSystem: "esm",
        },
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("servers.<name>");
    expect(message).toContain('["/api"]');
  });

  it("classifies pure-static framework output with one declared server as static with API", () => {
    const server = declaredServer();
    const buildOutput = framework(false);
    const result = classify({
      framework: buildOutput,
      servers: [server],
      inference: AMBIGUOUS_INFERENCE,
    });

    expect(result).toEqual({
      kind: "static-with-api",
      framework: buildOutput,
      server,
    });
    expect(result.kind === "static-with-api" && result.server).toBe(server);
  });

  it("classifies framework server compute without a declaration as framework only", () => {
    const buildOutput = framework(true);

    expect(
      classify({
        framework: buildOutput,
        inference: AMBIGUOUS_INFERENCE,
      }),
    ).toEqual({ kind: "framework-only", framework: buildOutput });
  });

  it("classifies pure-static framework output without a declaration as framework only", () => {
    const buildOutput = framework(false);

    expect(classify({ framework: buildOutput })).toEqual({
      kind: "framework-only",
      framework: buildOutput,
    });
  });
});

// Not redundant with the declared-entrypoint tests: an escaping `main` produced
// a green build and a cold-start failure in production, with nothing rejecting
// it in between.
describe("classifyWorkload inferred entrypoint validation", () => {
  function classifyInferred(entrypoint: string): WorkloadClassification {
    return classifyWorkload({
      framework: null,
      servers: [],
      hasStaticOrigin: false,
      inference: () => ({ kind: "found", entrypoint, moduleSystem: "esm" }),
    });
  }

  it("accepts an inferred entrypoint inside the project", () => {
    expect(classifyInferred("dist/server.js")).toEqual({
      kind: "standalone-server",
      server: {
        computeName: "default",
        entrypoint: "dist/server.js",
        routePrefixes: ["/"],
        includePaths: [],
      },
    });
  });

  it.each([
    ["parent traversal", "../dist/server.js"],
    ["nested traversal", "app/../../server.js"],
    ["traversal behind a dot segment", "./../../server.js"],
    ["POSIX absolute", "/opt/app/server.js"],
    ["Windows absolute", "C:\\app\\server.js"],
  ])("rejects an inferred %s entrypoint", (_label, entrypoint) => {
    expect(() => classifyInferred(entrypoint)).toThrow(
      WorkloadConfigurationError,
    );
  });

  it("quotes the offending path and names the remedy", () => {
    let message = "";
    try {
      classifyInferred("../dist/server.js");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('"../dist/server.js"');
    expect(message).toContain("servers.<name>.entrypoint");
  });
});

describe("classifyWorkload unsupported compute combinations", () => {
  it("rejects framework server compute plus a declared server", () => {
    const server = declaredServer();
    const buildOutput = framework(true);
    const result = classify({ framework: buildOutput, servers: [server] });

    expect(result).toEqual({
      kind: "unsupported-multi-compute",
      framework: buildOutput,
      servers: [server],
      message: expect.any(String),
    });
    if (result.kind !== "unsupported-multi-compute") {
      throw new Error("Expected unsupported classification");
    }
    expect(result.message).toContain("Next.js");
    expect(result.message).toContain(
      "one application server per deployment plus middleware",
    );
    expect(result.message).toContain("Next.js's native API routes");
    expect(result.message).toContain("consolidate into one server");
    expect(result.message).toContain("deploy the API as its own Amplify app");
    expectAllowedWording(result.message);
  });

  it("rejects two declared ordinary servers without selecting either", () => {
    const api = declaredServer("api", "api/server.js");
    const web = declaredServer("web", "web/server.js");
    const result = classify({
      servers: [api, web],
      inference: {
        kind: "found",
        entrypoint: "server.js",
        moduleSystem: "cjs",
      },
    });

    expect(result.kind).toBe("unsupported-multi-compute");
    if (result.kind !== "unsupported-multi-compute") {
      throw new Error("Expected unsupported classification");
    }
    expect(result.servers).toEqual([api, web]);
    expect(result.message).toContain('"api"');
    expect(result.message).toContain('"web"');
    expect(result.message).toContain(
      "one application server per deployment plus middleware",
    );
    expect(result.message).toContain("native API routes");
    expect(result.message).toContain("consolidate into one server");
    expect(result.message).toContain("deploy the API as its own Amplify app");
    expectAllowedWording(result.message);
  });

  it("rejects two declarations fronting framework-free static output", () => {
    const api = declaredServer("api", "api/server.js");
    const web = declaredServer("web", "web/server.js");
    const result = classify({
      servers: [api, web],
      hasStaticOrigin: true,
    });

    expect(result.kind).toBe("unsupported-multi-compute");
    if (result.kind !== "unsupported-multi-compute") {
      throw new Error("Expected unsupported classification");
    }
    expect(result.servers).toEqual([api, web]);
    expect(result.message).toContain(
      "one application server per deployment plus middleware",
    );
    expectAllowedWording(result.message);
  });

  it("rejects two declarations even for pure-static framework output", () => {
    const result = classify({
      framework: { name: "Astro", hasServerCompute: false },
      servers: [declaredServer(), declaredServer("admin", "admin.js")],
    });

    expect(result.kind).toBe("unsupported-multi-compute");
    if (result.kind !== "unsupported-multi-compute") {
      throw new Error("Expected unsupported classification");
    }
    expect(result.message).toContain("Astro's native API routes");
    expectAllowedWording(result.message);
  });
});

describe("classifyWorkload configuration failures", () => {
  it("lists ambiguous inferred candidates and tells the customer what to declare", () => {
    expect(() => classify({ inference: AMBIGUOUS_INFERENCE })).toThrowError(
      new WorkloadConfigurationError(
        "Multiple server entrypoint candidates were found: server.js, server.mjs. Declare servers.<name>.entrypoint in amplify.jsonc to select the application server explicitly.",
      ),
    );

    try {
      classify({ inference: AMBIGUOUS_INFERENCE });
    } catch (error) {
      expect(error).toBeInstanceOf(WorkloadConfigurationError);
      expectAllowedWording((error as Error).message);
    }
  });

  it("explains how to configure a project when inference finds nothing", () => {
    expect(() => classify({})).toThrowError(
      /No server entrypoint was found.*servers\.<name>\.entrypoint.*amplify\.jsonc/,
    );

    try {
      classify({});
    } catch (error) {
      expect(error).toBeInstanceOf(WorkloadConfigurationError);
      expectAllowedWording((error as Error).message);
    }
  });
});

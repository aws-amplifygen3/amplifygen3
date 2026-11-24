import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AmplifyServerConfig } from "../config/amplify-config.js";
import { normalizeServers } from "../types.js";
import { AmplifyBuildConfigError } from "./guards.js";
import { resolveBuildPlan } from "./resolve-plan.js";

// `normalizeServers` is wrapped rather than replaced: every test still runs the
// real implementation (including its `routes` -> `routePrefixes` default), and
// the wrapper only records whether step 6 was reached. That is what makes the
// two ordering tests below observable instead of merely asserted.
vi.mock("../types.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../types.js")>();
  return { ...actual, normalizeServers: vi.fn(actual.normalizeServers) };
});

const temps: string[] = [];

// The project root is realpathed because a home directory is commonly reached
// through a symlink, and the guards canonicalize before comparing containment.
function makeProjectRoot(): string {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "resolve-plan-test-")),
  );
  temps.push(root);
  return root;
}

function serverMap(
  entries: Record<string, AmplifyServerConfig>,
): ReadonlyMap<string, AmplifyServerConfig> {
  return new Map(Object.entries(entries));
}

function captureError(run: () => void): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error("expected the call to throw, but it returned normally");
}

const GENERIC_MULTI_COMPUTE_FRAGMENT =
  "one application server per deployment plus middleware";

beforeEach(() => {
  vi.mocked(normalizeServers).mockClear();
});

afterEach(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
  temps.length = 0;
});

describe("resolveBuildPlan", () => {
  // (a)
  it("omits staticAssetsDir entirely when no server declares a static directory", () => {
    const projectRoot = makeProjectRoot();

    const options = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers: serverMap({ web: { entrypoint: "server.js" } }),
    });

    expect("staticAssetsDir" in options).toBe(false);
    expect(options.outputDir).toBe(path.join(projectRoot, ".amplify"));
    expect(options.projectRoot).toBe(projectRoot);
  });

  // (b)
  it("lifts a declared static directory to the top level and strips it from the server declaration", () => {
    const projectRoot = makeProjectRoot();

    const options = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers: serverMap({
        api: {
          entrypoint: "server.js",
          routes: ["/api"],
          staticDirectory: "public",
        },
      }),
    });

    expect(options.staticAssetsDir).toBe("public");
    expect(options.servers).toEqual({
      api: { entrypoint: "server.js", routes: ["/api"] },
    });
    expect(options.servers?.["api"]).not.toHaveProperty("staticDirectory");
  });

  // (c) Ordering control: step 3 must run before step 6, so the customer is
  // told about `static_directory` rather than being sent to the generic
  // multi-server message that never mentions static output.
  it("rejects two servers declaring static_directory with a message naming static_directory", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({
          api: { entrypoint: "api.js", staticDirectory: "public" },
          web: { entrypoint: "web.js", staticDirectory: "dist" },
        }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toContain("static_directory");
    expect(error.message).not.toContain(GENERIC_MULTI_COMPUTE_FRAGMENT);
    expect(error.message).toContain("api");
    expect(error.message).toContain("web");
    expect(vi.mocked(normalizeServers)).not.toHaveBeenCalled();
  });

  // (d) The shadowing guard reads `routePrefixes`, which only acquires "/" for
  // an omitted `routes` inside `normalizeServers`. This case therefore fails if
  // step 7 were ever hoisted above step 6.
  it("rejects a server that omits routes while declaring a static directory", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({
          web: { entrypoint: "server.js", staticDirectory: "public" },
        }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toContain("public");
    expect(error.message).toContain('"/"');
    expect(vi.mocked(normalizeServers)).toHaveBeenCalledTimes(1);
  });

  // (e)
  it("accepts a prefixed server beside a static directory", () => {
    const projectRoot = makeProjectRoot();

    const options = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers: serverMap({
        api: {
          entrypoint: "api.js",
          routes: ["/api"],
          staticDirectory: "public",
        },
      }),
    });

    expect(options.staticAssetsDir).toBe("public");
    expect(options.servers).toEqual({
      api: { entrypoint: "api.js", routes: ["/api"] },
    });
  });

  // (f)
  it("rejects a static directory equal to the output directory", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({
          api: {
            entrypoint: "api.js",
            routes: ["/api"],
            staticDirectory: ".amplify",
          },
        }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toContain(".amplify");
  });

  // (g)
  it("always populates servers so packageServer never falls back to inference", () => {
    const projectRoot = makeProjectRoot();

    const options = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers: serverMap({ web: { entrypoint: "server.js" } }),
    });

    expect(options.servers).toBeDefined();
    expect(options.servers).not.toBeUndefined();
    expect(Object.keys(options.servers ?? {})).toEqual(["web"]);
  });

  // (h) Ordering control for step 5. The fixture is deliberately a SINGLE
  // server declaring NO static directory: with two servers, or with any static
  // directory present, step 3's multi-static check could throw first and this
  // spy assertion would pass vacuously - `normalizeServers` would indeed never
  // have been reached, but not because the output-directory guard fired.
  // Constrained this way, the test genuinely fails an implementation that moves
  // the destructive-path guard after `normalizeServers`.
  it('rejects output_directory "." before any later validation runs', () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".",
        servers: serverMap({ web: { entrypoint: "server.js" } }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toContain("project root");
    expect(vi.mocked(normalizeServers)).not.toHaveBeenCalled();
  });

  // (i)
  it("accepts an entrypoint inside a build output that does not exist yet", () => {
    const projectRoot = makeProjectRoot();

    const options = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers: serverMap({ web: { entrypoint: "dist/server.js" } }),
    });

    expect(options.servers).toEqual({ web: { entrypoint: "dist/server.js" } });
  });

  // (j) The file need not exist: the rejection is about the language the
  // tracer can read, decided before the customer build runs.
  it("rejects a TypeScript entrypoint while tracing is on", () => {
    const projectRoot = makeProjectRoot();

    for (const trace of [undefined, true]) {
      const error = captureError(() => {
        resolveBuildPlan({
          projectRoot,
          outputDirectory: ".amplify",
          servers: serverMap({ api: { entrypoint: "server/amplify.ts" } }),
          ...(trace === undefined ? {} : { trace }),
        });
      });

      expect(error).toBeInstanceOf(AmplifyBuildConfigError);
      expect(error.message).toContain('"server/amplify.ts"');
      expect(error.message).toContain("TypeScript");
    }
  });

  // (k) `--no-trace` copies the whole project, so nothing can be left out and
  // the entrypoint passes through unchanged.
  it("accepts a TypeScript entrypoint when tracing is off", () => {
    const projectRoot = makeProjectRoot();

    const options = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers: serverMap({ api: { entrypoint: "server/amplify.ts" } }),
      trace: false,
    });

    expect(options.servers).toEqual({
      api: { entrypoint: "server/amplify.ts" },
    });
    expect(options.trace).toBe(false);
  });

  // (l) Ordering control for step 6b: a config that can never succeed is
  // reported for the reason that applies to the whole config, not for one
  // server's entrypoint.
  it("reports the one-server limit before a TypeScript entrypoint", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({
          api: { entrypoint: "server/api.ts" },
          web: { entrypoint: "server/web.ts" },
        }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toContain(GENERIC_MULTI_COMPUTE_FRAGMENT);
    expect(error.message).not.toContain("TypeScript");
  });
});

describe("resolveBuildPlan input handling", () => {
  it("returns an identical plan for repeated calls and never mutates the caller's map", () => {
    const projectRoot = makeProjectRoot();
    const servers = serverMap({
      api: {
        entrypoint: "api.js",
        routes: ["/api"],
        staticDirectory: "public",
      },
    });

    const first = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers,
    });
    const second = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers,
    });

    expect(second).toEqual(first);
    expect(servers.get("api")).toEqual({
      entrypoint: "api.js",
      routes: ["/api"],
      staticDirectory: "public",
    });
  });

  it("copies declared routes instead of aliasing the caller's array", () => {
    const projectRoot = makeProjectRoot();
    const routes = ["/api"];

    const options = resolveBuildPlan({
      projectRoot,
      outputDirectory: ".amplify",
      servers: serverMap({ api: { entrypoint: "api.js", routes } }),
    });

    expect(options.servers?.["api"]?.routes).not.toBe(routes);
    expect(options.servers?.["api"]?.routes).toEqual(["/api"]);
  });

  // The orchestrator guarantees a non-empty map. Documented here so the failure
  // is a loud rejection from `normalizeServers` rather than a silent success
  // that would hand `servers: undefined` to `packageServer` and re-enable its
  // inference branch.
  it("rejects an empty server map rather than succeeding with no servers", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({}),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toContain("at least one server");
  });

  it("rewraps an invalid server name as AmplifyBuildConfigError with the message verbatim", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({ Middleware: { entrypoint: "server.js" } }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toBe(
      'Invalid server name "Middleware": must match /^[a-z][a-z0-9-]*$/ (lowercase, starts with letter, alphanumeric and hyphens only).',
    );
  });

  it("rewraps an escaping entrypoint as AmplifyBuildConfigError with the message verbatim", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({ web: { entrypoint: "../outside.js" } }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toBe(
      'Server "web": entrypoint "../outside.js" escapes the project directory via parent traversal.',
    );
  });

  // Control for the two rewraps above: fails if the predicate is widened to
  // `instanceof Error`, which would relabel adapter bugs as customer mistakes.
  it("lets a non-plain Error from normalizeServers propagate untouched", () => {
    const projectRoot = makeProjectRoot();
    vi.mocked(normalizeServers).mockImplementationOnce(() => {
      throw new TypeError("cannot read properties of undefined");
    });

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({ web: { entrypoint: "server.js" } }),
      });
    });

    expect(error).toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(AmplifyBuildConfigError);
  });

  it("rejects an empty output directory, which resolves to the project root", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: "",
        servers: serverMap({ web: { entrypoint: "server.js" } }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toContain("project root");
  });

  // The error-class assertion is not redundant: `normalizeServers` throws a plain
  // Error, and only the rewrap here keeps this from printing an adapter stack trace.
  it("rejects an empty routes array as a customer configuration error", () => {
    const projectRoot = makeProjectRoot();

    const error = captureError(() => {
      resolveBuildPlan({
        projectRoot,
        outputDirectory: ".amplify",
        servers: serverMap({
          api: { entrypoint: "api.js", routes: [], staticDirectory: "public" },
        }),
      });
    });

    expect(error).toBeInstanceOf(AmplifyBuildConfigError);
    expect(error.message).toContain("empty list");
    expect(error.message).toContain('"/api"');
  });
});

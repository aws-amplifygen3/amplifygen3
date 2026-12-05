import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PackageResult, PackageServerOptions } from "../index.js";
import { runBuild } from "./build.js";

// Call-order recorder. Declared through `vi.hoisted` because the `vi.mock`
// factories below are hoisted above every import and cannot close over an
// ordinary top-level binding.
const { calls, passThrough } = vi.hoisted(() => ({
  calls: [] as string[],
  // Each factory below registers its recording wrapper here, so beforeEach can
  // put it back after a test replaced the implementation.
  passThrough: {} as Record<string, (...args: never[]) => unknown>,
}));

// Every module is PARTIALLY mocked: the default implementation is the real one,
// so each test exercises real behavior, and the wrapper only records the call.
// Tests that must not pay for a real packaging override the spy explicitly.
vi.mock("../config/amplify-config.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../config/amplify-config.js")>();
  const readAmplifyConfigImpl = (projectRoot: string) => {
    calls.push("readAmplifyConfig");
    return actual.readAmplifyConfig(projectRoot);
  };
  passThrough.readAmplifyConfig = readAmplifyConfigImpl as never;
  return {
    ...actual,
    readAmplifyConfig: vi.fn(readAmplifyConfigImpl),
  };
});

vi.mock("./resolve-plan.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./resolve-plan.js")>();
  const resolveBuildPlanImpl = (
    input: import("./resolve-plan.js").BuildPlanInput,
  ) => {
    calls.push("resolveBuildPlan");
    return actual.resolveBuildPlan(input);
  };
  passThrough.resolveBuildPlan = resolveBuildPlanImpl as never;
  return {
    ...actual,
    resolveBuildPlan: vi.fn(resolveBuildPlanImpl),
  };
});

vi.mock("./run-project-build.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./run-project-build.js")>();
  const runProjectBuildImpl = async (
    options: import("./run-project-build.js").RunProjectBuildOptions,
  ) => {
    calls.push("runProjectBuild");
    await actual.runProjectBuild(options);
  };
  passThrough.runProjectBuild = runProjectBuildImpl as never;
  return {
    ...actual,
    runProjectBuild: vi.fn(runProjectBuildImpl),
  };
});

vi.mock("../index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../index.js")>();
  const packageServerImpl = async (options: PackageServerOptions) => {
    calls.push("packageServer");
    return actual.packageServer(options);
  };
  passThrough.packageServer = packageServerImpl as never;
  return {
    ...actual,
    packageServer: vi.fn(packageServerImpl),
  };
});

const { readAmplifyConfig } = await import("../config/amplify-config.js");
const { resolveBuildPlan } = await import("./resolve-plan.js");
const { runProjectBuild } = await import("./run-project-build.js");
const { packageServer } = await import("../index.js");

const PACKAGE_TIMEOUT_MS = 60_000;

const ESM_SERVER = `import http from "node:http";
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("ok");
});
server.listen(process.env.PORT, process.env.HOST);
`;

// The same server with a type annotation: valid TypeScript, not JavaScript.
const TS_SERVER = `import http from "node:http";
const port: number = Number(process.env.PORT);
http.createServer((req, res) => {
  res.writeHead(200);
  res.end("ok");
}).listen(port, process.env.HOST);
`;

const FAKE_RESULT: PackageResult = {
  outputDir: "/unused",
  classification: "standalone-server",
  computeNames: ["default"],
};

const temps: string[] = [];
let projectRoot: string;
let warnings: string[];
let infos: string[];

// realpath: a home directory is commonly reached through a symlink, and the
// guards canonicalize before comparing containment.
beforeEach(() => {
  calls.length = 0;
  warnings = [];
  infos = [];
  projectRoot = realpathSync(
    mkdtempSync(path.join(tmpdir(), "amplify-build-")),
  );
  temps.push(projectRoot);

  // Several tests replace an implementation (mockResolvedValue /
  // mockImplementation). mockClear drops call records only, so the override
  // would leak into the next test; mockReset drops it and mockImplementation
  // puts the pass-through back.
  for (const [fn, impl] of [
    [readAmplifyConfig, passThrough.readAmplifyConfig],
    [resolveBuildPlan, passThrough.resolveBuildPlan],
    [runProjectBuild, passThrough.runProjectBuild],
    [packageServer, passThrough.packageServer],
  ] as const) {
    vi.mocked(fn).mockReset();
    vi.mocked(fn).mockImplementation(impl as never);
  }

  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
    infos.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function write(relative: string, contents: string): void {
  const absolute = path.join(projectRoot, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents, "utf8");
}

/** A packageable project with NO `build` script, so no child process is spawned. */
function writeProject(): void {
  write("package.json", JSON.stringify({ name: "qa", private: true }));
  write("server.js", ESM_SERVER);
}

function writeConfig(config: unknown): void {
  write("amplify.jsonc", JSON.stringify(config, null, 2));
}

async function captureRejection(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw new Error(`Expected an Error, received ${String(error)}`);
  }
  throw new Error("Expected the call to reject, but it resolved");
}

/** Options handed to `packageServer`, for precedence assertions. */
function packagedOptions(): PackageServerOptions {
  const call = vi.mocked(packageServer).mock.calls[0];
  if (call === undefined) {
    throw new Error("packageServer was never called");
  }
  return call[0];
}

describe("runBuild ordering", () => {
  it(
    "(a) reads config, resolves the plan, runs the project build, then packages - in that order",
    async () => {
      writeProject();
      writeConfig({ servers: { default: { entrypoint: "server.js" } } });

      await runBuild({ projectRoot, flags: {} });

      expect(calls).toEqual([
        "readAmplifyConfig",
        "resolveBuildPlan",
        "runProjectBuild",
        "packageServer",
      ]);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it("exits without packaging when an outer invocation is already building this project", async () => {
    writeProject();
    writeConfig({ servers: { default: { entrypoint: "server.js" } } });
    write(".amplify/marker", "previous artifact");
    vi.stubEnv("AMPLIFY_NODEJS_BUILD_ACTIVE", projectRoot);

    try {
      await runBuild({ projectRoot, flags: { entrypoint: "server.js" } });
    } finally {
      vi.unstubAllEnvs();
    }

    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
    expect(infos.join("\n")).toContain("exits without packaging");
    expect(existsSync(path.join(projectRoot, ".amplify", "marker"))).toBe(true);
  });

  it("(b) a config error rejects before the project build is spawned", async () => {
    writeProject();
    write("amplify.jsonc", '{ "servers": [] }');

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: {} }),
    );

    expect(error.name).toBe("AmplifyConfigError");
    // The ordering control: an implementation that builds first fails here.
    expect(vi.mocked(runProjectBuild)).toHaveBeenCalledTimes(0);
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
    expect(calls).toEqual(["readAmplifyConfig"]);
  });

  it.each([
    ["parent traversal", "../escape"],
    ["absolute path", "/tmp/public"],
    ["drive-rooted path", "C:\\win"],
  ])(
    "rejects an impossible static_directory (%s) before the project build is spawned",
    async (_label, staticDirectory) => {
      writeProject();
      writeConfig({
        servers: {
          api: {
            entrypoint: "server.js",
            routes: ["/api"],
            static_directory: staticDirectory,
          },
        },
      });

      const error = await captureRejection(() =>
        runBuild({ projectRoot, flags: {} }),
      );

      expect(error.name).toBe("StaticAssetsError");
      // The ordering control: an implementation that builds first fails here.
      expect(vi.mocked(runProjectBuild)).toHaveBeenCalledTimes(0);
      expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
      expect(calls).toEqual(["readAmplifyConfig", "resolveBuildPlan"]);
    },
  );

  it(
    "still accepts a static directory the build has yet to create",
    async () => {
      writeProject();
      writeConfig({
        servers: {
          api: {
            entrypoint: "server.js",
            routes: ["/api"],
            static_directory: "generated",
          },
        },
      });
      // Stands in for a build script that emits the static output.
      vi.mocked(runProjectBuild).mockImplementation(async () => {
        calls.push("runProjectBuild");
        write("generated/index.html", "<html>built</html>");
      });

      await runBuild({ projectRoot, flags: {} });

      expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(1);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it("rejects an invalid config before the plan is resolved", async () => {
    writeProject();
    write("amplify.jsonc", '{ "deploy": { "output_directory": 7 } }');

    await captureRejection(() => runBuild({ projectRoot, flags: {} }));

    expect(vi.mocked(resolveBuildPlan)).toHaveBeenCalledTimes(0);
  });

  it("rejects an unsupported multi-server config before the project build is spawned", async () => {
    writeProject();
    write("api.js", ESM_SERVER);
    writeConfig({
      servers: {
        api: { entrypoint: "api.js" },
        web: { entrypoint: "server.js" },
      },
    });

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: {} }),
    );

    expect(error.name).toBe("AmplifyBuildConfigError");
    expect(error.message).toContain(
      "one application server per deployment plus middleware",
    );
    expect(error.message).toContain("api");
    expect(error.message).toContain("web");

    // The ordering control: an implementation that builds first fails here.
    expect(vi.mocked(runProjectBuild)).toHaveBeenCalledTimes(0);
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
    expect(calls).toEqual(["readAmplifyConfig", "resolveBuildPlan"]);
  });
});

describe("runBuild entrypoint pre-flight", () => {
  it("rejects a directory entrypoint WITHOUT deleting a previous artifact", async () => {
    writeProject();
    mkdirSync(path.join(projectRoot, "dist"), { recursive: true });
    // A previous artifact the customer must not lose.
    write(".amplify/deployment-manifest.json", '{"marker":"previous"}');

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { entrypoint: "dist" } }),
    );

    expect(error.message).toContain(path.join(projectRoot, "dist"));
    // `existsSync` would return true for a directory and let the deletion run.
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
    expect(
      existsSync(
        path.join(projectRoot, ".amplify", "deployment-manifest.json"),
      ),
    ).toBe(true);
  });

  it("accepts a backslash entrypoint from flags, matching what the packager does", async () => {
    writeProject();
    write("dist/server.js", ESM_SERVER);
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

    await runBuild({ projectRoot, flags: { entrypoint: "dist\\server.js" } });

    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(1);
    expect(packagedOptions().servers?.["default"]?.entrypoint).toBe(
      "dist/server.js",
    );
  });

  it(
    "rejects a malformed package scope WITHOUT deleting a previous artifact",
    async () => {
      writeProject();
      write("package.json", "{ not json");
      writeConfig({ servers: { default: { entrypoint: "server.js" } } });
      write(".amplify/deployment-manifest.json", '{"marker":"previous"}');

      const error = await captureRejection(() =>
        runBuild({ projectRoot, flags: {} }),
      );

      expect(error.name).toBe("PackageScopeError");
      expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
      expect(
        existsSync(
          path.join(projectRoot, ".amplify", "deployment-manifest.json"),
        ),
      ).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "rejects a static directory symlink WITHOUT deleting a previous artifact",
    async () => {
      writeProject();
      write("public/index.html", "<html>ok</html>");
      write("shared/asset.txt", "shared");
      symlinkSync(
        path.join(projectRoot, "shared"),
        path.join(projectRoot, "public", "vendor"),
      );
      writeConfig({
        servers: {
          api: {
            entrypoint: "server.js",
            routes: ["/api"],
            static_directory: "public",
          },
        },
      });
      write(".amplify/deployment-manifest.json", '{"marker":"previous"}');

      const error = await captureRejection(() =>
        runBuild({ projectRoot, flags: {} }),
      );

      expect(error.name).toBe("StaticAssetsError");
      expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
      expect(
        existsSync(
          path.join(projectRoot, ".amplify", "deployment-manifest.json"),
        ),
      ).toBe(true);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "still packages a static tree whose links the copy accepts",
    async () => {
      writeProject();
      write("public/index.html", "<html>ok</html>");
      write("public/real.txt", "real");
      symlinkSync(
        path.join(projectRoot, "public", "real.txt"),
        path.join(projectRoot, "public", "aliased.txt"),
      );
      writeConfig({
        servers: {
          api: {
            entrypoint: "server.js",
            routes: ["/api"],
            static_directory: "public",
          },
        },
      });
      vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

      await runBuild({ projectRoot, flags: {} });

      expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(1);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it("rejects a missing entrypoint naming the resolved absolute path", async () => {
    writeProject();

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { entrypoint: "dist/server.js" } }),
    );

    expect(error.message).toContain(
      path.join(projectRoot, "dist", "server.js"),
    );
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
  });

  it("runs the pre-flight AFTER the project build, so a generated entrypoint passes", async () => {
    writeProject();
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);
    // Stands in for a build script that emits dist/server.js.
    vi.mocked(runProjectBuild).mockImplementation(async () => {
      calls.push("runProjectBuild");
      write("dist/server.js", ESM_SERVER);
    });

    await runBuild({ projectRoot, flags: { entrypoint: "dist/server.js" } });

    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(1);
  });

  // Tracing would keep a TypeScript entrypoint but skip its imports, so the
  // rejection must land before the project build is spawned and before the
  // previous artifact is deleted.
  it("rejects a TypeScript entrypoint from flags BEFORE the project build, keeping the previous artifact", async () => {
    writeProject();
    write("server/amplify.ts", TS_SERVER);
    write(".amplify/deployment-manifest.json", '{"marker":"previous"}');

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { entrypoint: "server/amplify.ts" } }),
    );

    expect(error.name).toBe("AmplifyBuildConfigError");
    expect(error.message).toContain('"server/amplify.ts"');
    expect(error.message).toContain("TypeScript");
    expect(vi.mocked(runProjectBuild)).toHaveBeenCalledTimes(0);
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
    expect(
      existsSync(
        path.join(projectRoot, ".amplify", "deployment-manifest.json"),
      ),
    ).toBe(true);
  });

  it("rejects a TypeScript entrypoint declared in the config the same way", async () => {
    writeProject();
    write("server/amplify.ts", TS_SERVER);
    writeConfig({ servers: { api: { entrypoint: "server/amplify.ts" } } });

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: {} }),
    );

    expect(error.name).toBe("AmplifyBuildConfigError");
    expect(error.message).toContain('Server "api"');
    expect(vi.mocked(runProjectBuild)).toHaveBeenCalledTimes(0);
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
  });

  it("packages a TypeScript entrypoint under --no-trace, which copies the whole project", async () => {
    writeProject();
    write("server/amplify.ts", TS_SERVER);
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

    await runBuild({
      projectRoot,
      flags: { entrypoint: "server/amplify.ts", noTrace: true },
    });

    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(1);
    expect(packagedOptions().trace).toBe(false);
    expect(packagedOptions().servers?.["default"]?.entrypoint).toBe(
      "server/amplify.ts",
    );
  });
});

describe("runBuild symlink pre-flight", () => {
  function seedPreviousArtifact(): string {
    write(".amplify/deployment-manifest.json", '{"marker":"previous"}');
    return path.join(projectRoot, ".amplify", "deployment-manifest.json");
  }

  // The offending link is imported by the entrypoint so the trace selects it;
  // the pre-flight must then reject it before packageServer's destructive
  // rmSync runs. A link the trace does NOT select is covered by the
  // "unrelated ... trace does not select" cases below.
  function writeProjectImporting(relativeImport: string): void {
    write("package.json", JSON.stringify({ name: "qa", private: true }));
    write(
      "server.js",
      `import ${JSON.stringify(relativeImport)};\n${ESM_SERVER}`,
    );
  }

  it("rejects a broken symlink WITHOUT deleting a previous artifact", async () => {
    writeProjectImporting("./dangling.js");
    const previous = seedPreviousArtifact();
    symlinkSync(
      path.join(projectRoot, "nowhere.js"),
      path.join(projectRoot, "dangling.js"),
    );

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { entrypoint: "server.js" } }),
    );

    expect(error.message).toContain("cannot be resolved");
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
    expect(existsSync(previous)).toBe(true);
  });

  it("rejects a symlink escaping the project WITHOUT deleting a previous artifact", async () => {
    writeProjectImporting("./leak.js");
    const previous = seedPreviousArtifact();
    const outside = realpathSync(
      mkdtempSync(path.join(tmpdir(), "amplify-build-outside-")),
    );
    temps.push(outside);
    writeFileSync(path.join(outside, "secret.js"), "export default 'hunter2';");
    symlinkSync(
      path.join(outside, "secret.js"),
      path.join(projectRoot, "leak.js"),
    );

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { entrypoint: "server.js" } }),
    );

    expect(error.message).toContain("outside the project root");
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
    expect(existsSync(previous)).toBe(true);
  });

  it("finds an offending symlink nested below the project root", async () => {
    writeProjectImporting("./nested/dep/index.js");
    const previous = seedPreviousArtifact();
    mkdirSync(path.join(projectRoot, "nested", "dep"), { recursive: true });
    symlinkSync(
      path.join(projectRoot, "nested", "dep", "gone.js"),
      path.join(projectRoot, "nested", "dep", "index.js"),
    );

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { entrypoint: "server.js" } }),
    );

    expect(error.message).toContain("cannot be resolved");
    expect(existsSync(previous)).toBe(true);
  });

  it("accepts a symlink that stays inside the project", async () => {
    writeProject();
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);
    write("lib/real.js", "export default 1;\n");
    symlinkSync(
      path.join(projectRoot, "lib", "real.js"),
      path.join(projectRoot, "aliased.js"),
    );

    await runBuild({ projectRoot, flags: { entrypoint: "server.js" } });

    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(1);
  });

  it("ignores an unrelated broken symlink the entrypoint does not import", async () => {
    writeProject();
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);
    // A broken link the server never imports (docs, tooling, unused package).
    mkdirSync(path.join(projectRoot, "docs"), { recursive: true });
    symlinkSync(
      path.join(projectRoot, "docs", "gone"),
      path.join(projectRoot, "docs", "broken-link"),
    );

    // The pre-flight must not reject it, so the build proceeds to packaging.
    await runBuild({ projectRoot, flags: { entrypoint: "server.js" } });

    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(1);
  });
});

describe("runBuild missing entrypoint", () => {
  it("names both remedies and the path a config would have been read from", async () => {
    writeProject();

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: {} }),
    );

    expect(error.message).toContain("--entrypoint");
    expect(error.message).toContain("entrypoint");
    expect(error.message).toContain("servers");
    expect(error.message).toContain(path.join(projectRoot, "amplify.jsonc"));
    expect(vi.mocked(runProjectBuild)).toHaveBeenCalledTimes(0);
  });
});

describe("runBuild flag precedence", () => {
  it("(i) --static-dir without --entrypoint is a usage error naming the flag and both ways forward", async () => {
    writeProject();
    writeConfig({ servers: { default: { entrypoint: "server.js" } } });

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { staticDir: "public" } }),
    );

    expect(error.message).toContain("--static-dir");
    expect(error.message).toContain("--entrypoint");
    expect(error.message).toContain("servers");
    // Not silently ignored: nothing downstream ran.
    expect(vi.mocked(runProjectBuild)).toHaveBeenCalledTimes(0);
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
  });

  it("(j) --route without --entrypoint is a usage error naming the flag", async () => {
    writeProject();
    writeConfig({ servers: { default: { entrypoint: "server.js" } } });

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { routes: ["/api"] } }),
    );

    expect(error.message).toContain("--route");
    expect(error.message).toContain("--entrypoint");
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
  });

  it("(j) --server-name without --entrypoint is a usage error naming the flag", async () => {
    writeProject();
    writeConfig({ servers: { default: { entrypoint: "server.js" } } });

    const error = await captureRejection(() =>
      runBuild({ projectRoot, flags: { serverName: "api" } }),
    );

    expect(error.message).toContain("--server-name");
    expect(error.message).toContain("--entrypoint");
    expect(vi.mocked(packageServer)).toHaveBeenCalledTimes(0);
  });

  it("names every orphaned flag when more than one is passed", async () => {
    writeProject();
    writeConfig({ servers: { default: { entrypoint: "server.js" } } });

    const error = await captureRejection(() =>
      runBuild({
        projectRoot,
        flags: { staticDir: "public", routes: ["/api"], serverName: "api" },
      }),
    );

    expect(error.message).toContain("--static-dir");
    expect(error.message).toContain("--route");
    expect(error.message).toContain("--server-name");
  });

  it("(m) --entrypoint beside a config servers block warns and the FLAG wins", async () => {
    writeProject();
    write("flag-server.js", ESM_SERVER);
    // Neither value is a substring of the other, or the warning assertions
    // below would pass vacuously. `config-server.js` is never created, so a
    // config win would fail the pre-flight instead of packaging.
    writeConfig({ servers: { web: { entrypoint: "config-server.js" } } });
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

    await runBuild({
      projectRoot,
      flags: { entrypoint: "flag-server.js" },
    });

    expect(Object.keys(packagedOptions().servers ?? {})).toEqual(["default"]);
    expect(packagedOptions().servers?.["default"]?.entrypoint).toBe(
      "flag-server.js",
    );
    const warning = warnings.join("\n");
    expect(warning).toContain("--entrypoint");
    expect(warning).toContain("flag-server.js");
    expect(warning).toContain("config-server.js");
  });

  it("builds the whole server from flags, including routes and static dir", async () => {
    writeProject();
    write("api.js", ESM_SERVER);
    mkdirSync(path.join(projectRoot, "public"), { recursive: true });
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

    await runBuild({
      projectRoot,
      flags: {
        entrypoint: "api.js",
        routes: ["/api"],
        staticDir: "public",
        serverName: "api",
      },
    });

    const options = packagedOptions();
    expect(Object.keys(options.servers ?? {})).toEqual(["api"]);
    expect(options.servers?.["api"]?.routes).toEqual(["/api"]);
    expect(options.staticAssetsDir).toBe("public");
  });

  it("does not warn about an ignored config when the config declares no servers", async () => {
    writeProject();
    writeConfig({ deploy: { output_directory: ".amplify" } });
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

    await runBuild({ projectRoot, flags: { entrypoint: "server.js" } });

    expect(warnings.join("\n")).not.toContain("ignored");
  });
});

describe("runBuild output directory precedence", () => {
  it(
    "(k) --output-dir differing from the config still succeeds, warns naming both, and lands the artifact in the flag's directory",
    async () => {
      writeProject();
      writeConfig({
        deploy: { output_directory: ".amplify" },
        servers: { default: { entrypoint: "server.js" } },
      });

      await runBuild({ projectRoot, flags: { outputDir: "dist" } });

      expect(
        existsSync(path.join(projectRoot, "dist", "deployment-manifest.json")),
      ).toBe(true);
      expect(existsSync(path.join(projectRoot, ".amplify"))).toBe(false);

      const warning = warnings.join("\n");
      expect(warning).toContain("dist");
      expect(warning).toContain(".amplify");
      // Repeated after packaging so it is the last thing on screen.
      const notices = warnings.filter(
        (line) => line.includes("dist") && line.includes(".amplify"),
      );
      expect(notices.length).toBeGreaterThanOrEqual(2);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it("(l) --output-dir matching the config value emits NO warning", async () => {
    writeProject();
    writeConfig({
      deploy: { output_directory: ".amplify" },
      servers: { default: { entrypoint: "server.js" } },
    });
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

    await runBuild({ projectRoot, flags: { outputDir: ".amplify" } });

    expect(warnings).toEqual([]);
  });

  it("uses the config output directory when no flag is given", async () => {
    writeProject();
    writeConfig({
      deploy: { output_directory: "build-out" },
      servers: { default: { entrypoint: "server.js" } },
    });
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

    await runBuild({ projectRoot, flags: {} });

    expect(packagedOptions().outputDir).toBe(
      path.join(projectRoot, "build-out"),
    );
    expect(warnings).toEqual([]);
  });

  it("defaults to .amplify when neither source names one", async () => {
    writeProject();
    vi.mocked(packageServer).mockResolvedValue(FAKE_RESULT);

    await runBuild({ projectRoot, flags: { entrypoint: "server.js" } });

    expect(packagedOptions().outputDir).toBe(
      path.join(projectRoot, ".amplify"),
    );
    expect(warnings).toEqual([]);
  });
});

describe("runBuild completion log", () => {
  it("reports the classification, compute names, and output directory", async () => {
    writeProject();
    vi.mocked(packageServer).mockResolvedValue({
      outputDir: path.join(projectRoot, ".amplify"),
      classification: "standalone-server",
      computeNames: ["default"],
    });

    await runBuild({ projectRoot, flags: { entrypoint: "server.js" } });

    const log = infos.join("\n");
    expect(log).toContain("standalone-server");
    expect(log).toContain("default");
    expect(log).toContain(path.join(projectRoot, ".amplify"));
  });
});

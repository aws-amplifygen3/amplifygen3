import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BuildFlags } from "./build/build.js";
import { AmplifyBuildConfigError } from "./build/guards.js";
import { ProjectBuildError } from "./build/run-project-build.js";
import { WorkloadConfigurationError } from "./classify.js";
import { AmplifyConfigError } from "./config/amplify-config.js";
import { RoutePrefixError } from "./routes/static-with-api.js";
import { StaticAssetsError } from "./static-assets.js";

vi.mock("./build/build.js", () => ({ runBuild: vi.fn() }));

const { runBuild } = await import("./build/build.js");
const { runCli, USAGE } = await import("./cli-main.js");

// Not `toContain("at ")`: `parseArgs`'s own message says "place it at the end",
// so that looser form passes vacuously on the usage cases asserted below.
const STACK_FRAME = /\n\s+at .*:\d+:\d+/;

let stdout: string[];
let stderr: string[];

beforeEach(() => {
  stdout = [];
  stderr = [];
  vi.mocked(runBuild).mockReset();
  vi.mocked(runBuild).mockResolvedValue(undefined);
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function requestedRoot(): string {
  const call = vi.mocked(runBuild).mock.calls[0];
  if (call === undefined) {
    throw new Error("runBuild was never called");
  }
  return call[0].projectRoot;
}

function requestedFlags(): BuildFlags {
  const call = vi.mocked(runBuild).mock.calls[0];
  if (call === undefined) {
    throw new Error("runBuild was never called");
  }
  return call[0].flags;
}

describe("project root resolution", () => {
  it("(c) argv [build] resolves the project root to cwd()", async () => {
    const code = await runCli(["build"]);

    expect(code).toBe(0);
    expect(requestedRoot()).toBe(process.cwd());
  });

  it("(d) argv [build, /tmp/x] uses that root", async () => {
    const code = await runCli(["build", "/tmp/x"]);

    expect(code).toBe(0);
    expect(requestedRoot()).toBe("/tmp/x");
  });

  it("resolves a relative project root to an absolute path", async () => {
    await runCli(["build", "some/app"]);

    expect(requestedRoot()).toBe(path.resolve(process.cwd(), "some/app"));
  });
});

describe("usage errors", () => {
  it("(e) a missing verb exits 1 with usage on stderr", async () => {
    const code = await runCli([]);

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain(USAGE);
    expect(stdout).toEqual([]);
    expect(vi.mocked(runBuild)).toHaveBeenCalledTimes(0);
  });

  it("(f) an unknown verb exits 1 rather than being treated as a path", async () => {
    const code = await runCli(["bogus"]);

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("bogus");
    expect(stderr.join("\n")).toContain(USAGE);
    expect(vi.mocked(runBuild)).toHaveBeenCalledTimes(0);
  });

  it("rejects more than two positionals", async () => {
    const code = await runCli(["build", "/tmp/x", "/tmp/y"]);

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain(USAGE);
    expect(vi.mocked(runBuild)).toHaveBeenCalledTimes(0);
  });

  it("converts an unknown flag into a usage error rather than a stack trace", async () => {
    const code = await runCli(["build", "--nope"]);

    expect(code).toBe(1);
    const output = stderr.join("\n");
    expect(output).toContain("--nope");
    expect(output).toContain(USAGE);
    expect(output).not.toMatch(/\n\s+at .*:\d+:\d+/);
    expect(vi.mocked(runBuild)).toHaveBeenCalledTimes(0);
  });

  it("converts a flag missing its value into a usage error", async () => {
    const code = await runCli(["build", "--entrypoint"]);

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain(USAGE);
    expect(vi.mocked(runBuild)).toHaveBeenCalledTimes(0);
  });
});

describe("help", () => {
  it("(g) --help exits 0 with usage on stdout", async () => {
    const code = await runCli(["--help"]);

    expect(code).toBe(0);
    expect(stdout.join("\n")).toContain(USAGE);
    expect(stderr).toEqual([]);
    expect(vi.mocked(runBuild)).toHaveBeenCalledTimes(0);
  });

  it("-h prints usage to stdout and exits 0 even without a verb", async () => {
    const code = await runCli(["-h"]);

    expect(code).toBe(0);
    expect(stdout.join("\n")).toContain(USAGE);
  });

  it("--help wins over an otherwise valid build invocation", async () => {
    const code = await runCli(["build", "--help"]);

    expect(code).toBe(0);
    expect(vi.mocked(runBuild)).toHaveBeenCalledTimes(0);
  });
});

describe("flag remapping", () => {
  it("remaps every parseArgs key to its camelCase BuildFlags field", async () => {
    await runCli([
      "build",
      "--entrypoint",
      "dist/server.js",
      "--route",
      "/api",
      "--route",
      "/events",
      "--static-dir",
      "public",
      "--output-dir",
      "dist",
      "--server-name",
      "api",
      "--no-trace",
    ]);

    expect(requestedFlags()).toEqual({
      entrypoint: "dist/server.js",
      routes: ["/api", "/events"],
      staticDir: "public",
      outputDir: "dist",
      serverName: "api",
      noTrace: true,
    });
  });

  it("preserves --route declaration order", async () => {
    await runCli(["build", "--route", "/b", "--route", "/a"]);

    expect(requestedFlags().routes).toEqual(["/b", "/a"]);
  });

  it("passes no flag fields when none are given", async () => {
    await runCli(["build"]);

    expect(requestedFlags()).toEqual({});
  });
});

const EXPECTED_CUSTOMER_ERRORS: readonly (readonly [string, Error])[] = [
  [
    "AmplifyBuildConfigError",
    new AmplifyBuildConfigError("entrypoint is not a file"),
  ],
  ["ProjectBuildError", new ProjectBuildError("build script exited 1")],
  [
    "AmplifyConfigError",
    new AmplifyConfigError("amplify.jsonc is not an object"),
  ],
  [
    "RoutePrefixError",
    new RoutePrefixError('route "api" needs a leading slash'),
  ],
  [
    "WorkloadConfigurationError",
    new WorkloadConfigurationError("one server per deployment"),
  ],
  ["StaticAssetsError", new StaticAssetsError("public is not a directory")],
];

describe("expected customer errors render without a stack", () => {
  for (const [name, error] of EXPECTED_CUSTOMER_ERRORS) {
    it(`${name} prints its message and no stack frames`, async () => {
      vi.mocked(runBuild).mockRejectedValue(error);

      const code = await runCli(["build", "/tmp/x"]);
      const output = stderr.join("\n");

      expect(code).toBe(1);
      expect(output).toContain(error.message);
      expect(output).not.toMatch(STACK_FRAME);
      expect(output).not.toContain(USAGE);
    });

    it(`${name} prints its full stack under --verbose`, async () => {
      vi.mocked(runBuild).mockRejectedValue(error);

      const code = await runCli(["build", "/tmp/x", "--verbose"]);
      const output = stderr.join("\n");

      expect(code).toBe(1);
      expect(output).toContain(error.message);
      expect(output).toMatch(STACK_FRAME);
    });
  }
});

describe("unexpected errors keep their stack", () => {
  it("a TypeError prints stack frames by default", async () => {
    vi.mocked(runBuild).mockRejectedValue(
      new TypeError("cannot read properties of undefined"),
    );

    const code = await runCli(["build", "/tmp/x"]);
    const output = stderr.join("\n");

    expect(code).toBe(1);
    expect(output).toContain("cannot read properties of undefined");
    expect(output).toMatch(STACK_FRAME);
  });

  it("a plain Error prints stack frames by default", async () => {
    vi.mocked(runBuild).mockRejectedValue(
      new Error("adapter invariant broken"),
    );

    const code = await runCli(["build", "/tmp/x"]);

    expect(code).toBe(1);
    expect(stderr.join("\n")).toMatch(STACK_FRAME);
  });

  it("--verbose on a non-Error rejection still renders the value", async () => {
    vi.mocked(runBuild).mockRejectedValue("plain string failure");

    const code = await runCli(["build", "/tmp/x", "--verbose"]);

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("plain string failure");
  });
});

describe("--verbose flag", () => {
  it("is documented in the usage block", () => {
    expect(USAGE).toContain("--verbose");
  });

  it("is not forwarded to runBuild as a build input", async () => {
    await runCli(["build", "/tmp/x", "--verbose"]);

    expect(requestedFlags()).toEqual({});
  });

  it("is accepted before the project root", async () => {
    const code = await runCli(["build", "--verbose", "/tmp/x"]);

    expect(code).toBe(0);
    expect(requestedRoot()).toBe("/tmp/x");
  });
});

describe("failure boundary", () => {
  it("(h) a thrown packaging error exits 1 with the message on stderr", async () => {
    vi.mocked(runBuild).mockRejectedValue(
      new Error("Packaging failed: manifest invalid"),
    );

    const code = await runCli(["build", "/tmp/x"]);

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("Packaging failed: manifest invalid");
  });

  it("does not print usage for a build failure", async () => {
    vi.mocked(runBuild).mockRejectedValue(new Error("boom"));

    await runCli(["build", "/tmp/x"]);

    expect(stderr.join("\n")).not.toContain(USAGE);
  });

  it("renders a non-Error rejection rather than swallowing it", async () => {
    vi.mocked(runBuild).mockRejectedValue("plain string failure");

    const code = await runCli(["build", "/tmp/x"]);

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("plain string failure");
  });
});

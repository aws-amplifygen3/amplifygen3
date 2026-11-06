import { EventEmitter } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ACTIVE_ENV = "AMPLIFY_NODEJS_BUILD_ACTIVE";
const DEPTH_ENV = "AMPLIFY_NODEJS_BUILD_DEPTH";
const NEXT_ENV = "AMPLIFY_NEXT_BUILD_ACTIVE";

interface RecordedSpawn {
  command: string;
  args: string[];
  cwd: string | undefined;
  stdio: unknown;
  shell: boolean | undefined;
  childEnv: NodeJS.ProcessEnv;
  activeDuringSpawn: string | undefined;
  depthDuringSpawn: string | undefined;
}

// Shared with the hoisted child_process mock. `calls` records everything the
// implementation hands the spawn plus the parent's env AT spawn time, which is
// what criteria (f) and (j) inspect.
const spawnState = vi.hoisted(() => ({
  calls: [] as RecordedSpawn[],
  exitCode: 0 as number | null,
  signal: null as string | null,
  spawnError: null as Error | null,
}));

vi.mock("node:child_process", () => ({
  spawn: (
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string;
      stdio?: unknown;
      shell?: boolean;
      env?: NodeJS.ProcessEnv;
    },
  ) => {
    spawnState.calls.push({
      command,
      args: [...args],
      cwd: options?.cwd,
      stdio: options?.stdio,
      shell: options?.shell,
      childEnv: { ...(options?.env ?? {}) },
      activeDuringSpawn: process.env[ACTIVE_ENV],
      depthDuringSpawn: process.env[DEPTH_ENV],
    });

    const child = new EventEmitter();
    setImmediate(() => {
      if (spawnState.spawnError !== null) {
        child.emit("error", spawnState.spawnError);
        return;
      }
      child.emit("exit", spawnState.exitCode, spawnState.signal);
    });
    return child;
  },
}));

const { ProjectBuildError, isProjectBuildInFlight, runProjectBuild } =
  await import("./run-project-build.js");

const temps: string[] = [];

function makeProject(
  packageJson: string | undefined,
  lockfile = "package-lock.json",
): string {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "run-project-build-")),
  );
  temps.push(root);
  if (packageJson !== undefined) {
    writeFileSync(path.join(root, "package.json"), packageJson);
  }
  writeFileSync(path.join(root, lockfile), "");
  return root;
}

function withBuildScript(command = "tsc -p ."): string {
  return JSON.stringify({
    name: "probe",
    version: "1.0.0",
    scripts: { build: command },
  });
}

let priorEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  spawnState.calls.length = 0;
  spawnState.exitCode = 0;
  spawnState.signal = null;
  spawnState.spawnError = null;
  priorEnv = {
    [ACTIVE_ENV]: process.env[ACTIVE_ENV],
    [DEPTH_ENV]: process.env[DEPTH_ENV],
    [NEXT_ENV]: process.env[NEXT_ENV],
  };
  delete process.env[ACTIVE_ENV];
  delete process.env[DEPTH_ENV];
  delete process.env[NEXT_ENV];
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
  temps.length = 0;
});

describe("runProjectBuild — no build script is a normal path", () => {
  // (a) A plain Express app has no build step. Skipping is the designed
  // outcome, not a failure: generic Node has no `next build` equivalent to
  // fall back to.
  it("does not spawn and does not throw when scripts.build is absent", async () => {
    const root = makeProject(
      JSON.stringify({ name: "probe", version: "1.0.0" }),
    );

    await expect(
      runProjectBuild({ projectRoot: root }),
    ).resolves.toBeUndefined();

    expect(spawnState.calls).toHaveLength(0);
    expect(console.info).toHaveBeenCalledTimes(1);
  });

  // (a) variant: `scripts` exists but carries no `build` key.
  it("skips when scripts exists without a build entry", async () => {
    const root = makeProject(
      JSON.stringify({ name: "probe", scripts: { test: "vitest run" } }),
    );

    await expect(
      runProjectBuild({ projectRoot: root }),
    ).resolves.toBeUndefined();

    expect(spawnState.calls).toHaveLength(0);
  });

  // (a) variant: an empty build script is nothing to run.
  it("skips when scripts.build is an empty string", async () => {
    const root = makeProject(
      JSON.stringify({ name: "probe", scripts: { build: "" } }),
    );

    await expect(
      runProjectBuild({ projectRoot: root }),
    ).resolves.toBeUndefined();

    expect(spawnState.calls).toHaveLength(0);
  });

  // (b) A tolerant JSON read: any parse failure means "no build script",
  // mirroring the adapter's hasBuildScript check.
  it("treats a malformed package.json as no build script rather than throwing", async () => {
    const root = makeProject("{ not valid json");

    await expect(
      runProjectBuild({ projectRoot: root }),
    ).resolves.toBeUndefined();

    expect(spawnState.calls).toHaveLength(0);
  });

  it("skips when package.json is missing entirely", async () => {
    const root = makeProject(undefined);

    await expect(
      runProjectBuild({ projectRoot: root }),
    ).resolves.toBeUndefined();

    expect(spawnState.calls).toHaveLength(0);
  });
});

describe("runProjectBuild — spawning the project's own script", () => {
  // (c) The customer's script runs through their own package manager, in their
  // project root, with stdio inherited so they see the output live.
  it("spawns `<pm> run build` with cwd = project root and inherited stdio", async () => {
    const root = makeProject(withBuildScript(), "pnpm-lock.yaml");

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls).toHaveLength(1);
    const [call] = spawnState.calls;
    expect(call.command).toBe("pnpm");
    expect(call.args).toEqual(["run", "build"]);
    expect(call.cwd).toBe(root);
    expect(call.stdio).toBe("inherit");
  });

  it("spawns through a shell only on Windows, where the managers are .cmd shims", async () => {
    const root = makeProject(withBuildScript());

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls[0].shell).toBe(process.platform === "win32");
  });

  // (d) Exit code is the only success signal. A script can print
  // "Build succeeded" and still fail; the code decides.
  it("throws naming the command, the manager and the exit code on non-zero exit", async () => {
    const root = makeProject(withBuildScript());
    spawnState.exitCode = 2;

    await expect(runProjectBuild({ projectRoot: root })).rejects.toThrow(
      ProjectBuildError,
    );

    spawnState.calls.length = 0;
    spawnState.exitCode = 2;
    const error = await runProjectBuild({ projectRoot: root }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("npm run build");
    expect(message).toContain("npm");
    expect(message).toContain("2");
  });

  it("throws when the child is killed by a signal", async () => {
    const root = makeProject(withBuildScript());
    spawnState.exitCode = null;
    spawnState.signal = "SIGTERM";

    await expect(runProjectBuild({ projectRoot: root })).rejects.toThrow(
      /SIGTERM/,
    );
  });

  it("propagates a spawn error", async () => {
    const root = makeProject(withBuildScript());
    spawnState.spawnError = new Error("ENOENT");

    await expect(runProjectBuild({ projectRoot: root })).rejects.toThrow(
      /ENOENT/,
    );
  });
});

describe("runProjectBuild — path sentinel AMPLIFY_NODEJS_BUILD_ACTIVE", () => {
  it("reports this project as in flight when the sentinel names it", () => {
    const root = makeProject(withBuildScript());
    process.env[ACTIVE_ENV] = `/some/other/project\n${root}`;

    expect(isProjectBuildInFlight(root)).toBe(true);
    expect(isProjectBuildInFlight("/some/third/project")).toBe(false);
  });

  it("recognises re-entry through a symlinked spelling of the same project", () => {
    const root = makeProject(withBuildScript());
    const link = path.join(realpathSync(tmpdir()), `rpb-link-${process.pid}`);
    rmSync(link, { force: true });
    symlinkSync(root, link);
    temps.push(link);
    process.env[ACTIVE_ENV] = root;

    expect(isProjectBuildInFlight(link)).toBe(true);
  });

  it("reports nothing in flight when the sentinel is unset", () => {
    const root = makeProject(withBuildScript());

    expect(isProjectBuildInFlight(root)).toBe(false);
  });

  // (f) A repo-level command building a DIFFERENT project must still run that
  // project's own script — the guard is keyed on path, not a boolean.
  it("still spawns when a different project is in flight, and adds this one for the child", async () => {
    const root = makeProject(withBuildScript());
    const other = "/some/other/project";
    process.env[ACTIVE_ENV] = other;

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls).toHaveLength(1);
    const active = new Set(
      (spawnState.calls[0].activeDuringSpawn ?? "").split("\n"),
    );
    expect(active.has(other)).toBe(true);
    expect(active.has(root)).toBe(true);
    expect(process.env[ACTIVE_ENV]).toBe(other);
  });

  // (g) Byte-for-byte restore of a pre-existing value.
  it("restores a pre-existing sentinel string byte-for-byte", async () => {
    const root = makeProject(withBuildScript());
    const preexisting = "/a/b\n/c/d";
    process.env[ACTIVE_ENV] = preexisting;

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls).toHaveLength(1);
    expect(process.env[ACTIVE_ENV]).toBe(preexisting);
  });

  // (h) A previously-unset variable must be DELETED, never left as the string
  // "undefined" — the restoreEnv semantics in nextjs/src/opennext/build.ts.
  it("deletes a previously-unset sentinel afterwards", async () => {
    const root = makeProject(withBuildScript());

    await runProjectBuild({ projectRoot: root });

    expect(ACTIVE_ENV in process.env).toBe(false);
    expect(DEPTH_ENV in process.env).toBe(false);
  });

  it("restores the sentinel even when the build fails", async () => {
    const root = makeProject(withBuildScript());
    spawnState.exitCode = 1;

    await expect(runProjectBuild({ projectRoot: root })).rejects.toThrow();

    expect(ACTIVE_ENV in process.env).toBe(false);
    expect(DEPTH_ENV in process.env).toBe(false);
  });

  // stale_state: two calls in one process; the second must not see the first's
  // mutation. runProjectBuild is a library export, so leakage is real.
  it("does not leak state between two calls in the same process", async () => {
    const first = makeProject(withBuildScript());
    const second = makeProject(withBuildScript());

    await runProjectBuild({ projectRoot: first });
    await runProjectBuild({ projectRoot: second });

    expect(spawnState.calls).toHaveLength(2);
    expect(spawnState.calls[1].activeDuringSpawn).toBe(second);
    expect(ACTIVE_ENV in process.env).toBe(false);
  });
});

describe("runProjectBuild — depth ceiling AMPLIFY_NODEJS_BUILD_DEPTH", () => {
  // (j) Without this the depth backstop could be omitted entirely and every
  // other criterion would still pass, since the sentinel satisfies them all.
  it("hands the child a depth incremented by one above the parent's", async () => {
    const root = makeProject(withBuildScript());
    process.env[DEPTH_ENV] = "2";

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls).toHaveLength(1);
    expect(spawnState.calls[0].childEnv[DEPTH_ENV]).toBe("3");
    expect(spawnState.calls[0].childEnv[ACTIVE_ENV]).toContain(root);
    expect(process.env[DEPTH_ENV]).toBe("2");
  });

  it("starts the child at depth 1 when the parent has no depth set", async () => {
    const root = makeProject(withBuildScript());

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls[0].childEnv[DEPTH_ENV]).toBe("1");
  });

  it("treats a non-numeric depth as zero", async () => {
    const root = makeProject(withBuildScript());
    process.env[DEPTH_ENV] = "not-a-number";

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls[0].childEnv[DEPTH_ENV]).toBe("1");
  });

  // (k) The ceiling is the only thing that can stop this call: the project is
  // absent from the sentinel, so the good-outcome skip does not apply.
  it("aborts naming the ceiling when the depth would exceed 4, without spawning", async () => {
    const root = makeProject(withBuildScript());
    process.env[DEPTH_ENV] = "4";
    expect(process.env[ACTIVE_ENV]).toBeUndefined();

    const error = await runProjectBuild({ projectRoot: root }).catch(
      (thrown: unknown) => thrown,
    );

    expect(spawnState.calls).toHaveLength(0);
    expect(error).toBeInstanceOf(ProjectBuildError);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain(DEPTH_ENV);
    expect(message).toContain("4");
    expect(process.env[DEPTH_ENV]).toBe("4");
  });

  it("allows the boundary depth that lands exactly on the ceiling", async () => {
    const root = makeProject(withBuildScript());
    process.env[DEPTH_ENV] = "3";

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls[0].childEnv[DEPTH_ENV]).toBe("4");
  });
});

describe("runProjectBuild — sentinel isolation from the Next.js adapter", () => {
  // (i) A monorepo with both adapters inherits env through a root
  // `turbo build`; a shared sentinel would let one adapter suppress the other.
  it("never reads AMPLIFY_NEXT_BUILD_ACTIVE, even when it names this project", async () => {
    const root = makeProject(withBuildScript());
    process.env[NEXT_ENV] = root;

    await runProjectBuild({ projectRoot: root });

    expect(spawnState.calls).toHaveLength(1);
    expect(process.env[NEXT_ENV]).toBe(root);
  });

  it("does not mention AMPLIFY_NEXT_BUILD_ACTIVE anywhere in its source", () => {
    const source = readFileSync(
      new URL("./run-project-build.ts", import.meta.url),
      "utf-8",
    );

    expect(source).toContain(ACTIVE_ENV);
    expect(source).not.toContain(NEXT_ENV);
  });
});

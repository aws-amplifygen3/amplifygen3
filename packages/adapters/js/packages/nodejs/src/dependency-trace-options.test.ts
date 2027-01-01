import { beforeEach, describe, expect, it, vi } from "vitest";

// The behavioral trace tests in dependency-trace.test.ts need the real nft, so
// the option set — which is a PARITY decision, not an outcome — is pinned in its
// own file. On a Node >= 22 builder the real trace produces the same closure
// whether or not `moduleSyncCatchall` is passed, so only an assertion on the
// call itself catches a regression on every builder version.
const { nodeFileTrace, nftResolve } = vi.hoisted(() => ({
  nodeFileTrace: vi.fn(),
  nftResolve: vi.fn(),
}));
vi.mock("@vercel/nft", () => ({ nodeFileTrace, resolve: nftResolve }));

const { traceProjectDependencies } = await import("./dependency-trace.js");

beforeEach(() => {
  nodeFileTrace.mockReset();
  nodeFileTrace.mockResolvedValue({
    fileList: new Set<string>(),
    warnings: new Set<Error>(),
  });
  nftResolve.mockReset();
});

describe("traceProjectDependencies", () => {
  it("passes the widening flags Next and Vercel's Node builder both pass", async () => {
    await traceProjectDependencies("/project", "dist/server.mjs");

    expect(nodeFileTrace).toHaveBeenCalledTimes(1);
    const options = nodeFileTrace.mock.calls[0][1];
    expect(options.mixedModules).toBe(true);
    expect(options.moduleSyncCatchall).toBe(true);
  });

  it("passes the conditions the compute's Node runtime enables", async () => {
    // Node's default user conditions are `node` and `node-addons`. Under nft's
    // bare ["node"] default, a package that lists a node-addons branch first
    // would trace a different branch than the one the runtime loads. The hook
    // unions every reachable set per specifier, and the job-level set is the
    // primary runtime's.
    await traceProjectDependencies("/project", "dist/server.mjs");

    expect(nodeFileTrace).toHaveBeenCalledTimes(1);
    const options = nodeFileTrace.mock.calls[0][1];
    expect(options.conditions).toEqual(["node", "node-addons"]);
  });

  it("resolves every specifier under each runtime-reachable condition set", async () => {
    // The trace walks the graph once, and the resolve hook returns the union
    // across Node's default set, `--no-addons`, and the declared extras on and
    // off, so no runtime flag combination selects a branch the artifact lacks.
    await traceProjectDependencies("/project", "dist/server.mjs", ["winter"]);

    expect(nodeFileTrace).toHaveBeenCalledTimes(1);
    const options = nodeFileTrace.mock.calls[0][1];
    expect(options.conditions).toEqual(["node", "node-addons", "winter"]);

    const seen: string[][] = [];
    const job = { conditions: ["sentinel"] };
    nftResolve.mockImplementation(async (_id, _parent, passedJob) => {
      seen.push([...(passedJob as { conditions: string[] }).conditions]);
      return "/project/node_modules/dep/entry.mjs";
    });
    const resolved = await options.resolve(
      "dep",
      "/project/dist/server.mjs",
      job,
      false,
    );
    expect(resolved).toBe("/project/node_modules/dep/entry.mjs");
    expect(seen).toEqual([
      ["node", "node-addons", "winter"],
      ["node", "winter"],
      ["node", "node-addons"],
      ["node"],
    ]);
    // The shared job's own set is restored after every swap.
    expect(job.conditions).toEqual(["sentinel"]);
  });

  it("resolves under every combination of the declared extras", async () => {
    // The runtime may launch with any subset of the declared `--conditions`
    // flags, and each subset can select a different branch, so `retail` alone
    // must find the retail entry even when `wholesale` is declared too.
    // Subsets run largest first, and the full set is the primary.
    await traceProjectDependencies("/project", "dist/server.mjs", [
      "wholesale",
      "retail",
    ]);
    const options = nodeFileTrace.mock.calls[0][1];
    expect(options.conditions).toEqual([
      "node",
      "node-addons",
      "wholesale",
      "retail",
    ]);
    const seen: string[][] = [];
    const job = { conditions: [] as string[] };
    nftResolve.mockImplementation(async (_id, _parent, passedJob) => {
      seen.push([...(passedJob as { conditions: string[] }).conditions]);
      return "/project/node_modules/dep/entry.mjs";
    });
    await options.resolve("dep", "/project/dist/server.mjs", job, false);
    expect(seen).toEqual([
      ["node", "node-addons", "wholesale", "retail"],
      ["node", "wholesale", "retail"],
      ["node", "node-addons", "wholesale"],
      ["node", "wholesale"],
      ["node", "node-addons", "retail"],
      ["node", "retail"],
      ["node", "node-addons"],
      ["node"],
    ]);
  });

  it("covers all-and-none with a warning beyond five declared extras", async () => {
    // The enumeration doubles per declared condition. Past five, the trace
    // keeps the full set and the empty set and says so in a warning instead
    // of silently dropping the other combinations.
    const extras = ["one", "two", "three", "four", "five", "six"];
    const result = await traceProjectDependencies(
      "/project",
      "dist/server.mjs",
      extras,
    );
    const options = nodeFileTrace.mock.calls[0][1];
    expect(options.conditions).toEqual(["node", "node-addons", ...extras]);
    const seen: string[][] = [];
    const job = { conditions: [] as string[] };
    nftResolve.mockImplementation(async (_id, _parent, passedJob) => {
      seen.push([...(passedJob as { conditions: string[] }).conditions]);
      return "/project/node_modules/dep/entry.mjs";
    });
    await options.resolve("dep", "/project/dist/server.mjs", job, false);
    expect(seen).toEqual([
      ["node", "node-addons", ...extras],
      ["node", ...extras],
      ["node", "node-addons"],
      ["node"],
    ]);
    expect(result.warnings.join("\n")).toContain("6 extra runtime conditions");
  });

  it("packages the union when the sets resolve different branches", async () => {
    await traceProjectDependencies("/project", "dist/server.mjs");
    const options = nodeFileTrace.mock.calls[0][1];
    const job = { conditions: [] as string[] };
    nftResolve.mockImplementation(async (_id, _parent, passedJob) => {
      const conditions = (passedJob as { conditions: string[] }).conditions;
      return conditions.includes("node-addons")
        ? "/project/node_modules/dep/active.mjs"
        : "/project/node_modules/dep/fallback.mjs";
    });
    const resolved = await options.resolve(
      "dep",
      "/project/dist/server.mjs",
      job,
      false,
    );
    expect(resolved).toEqual([
      "/project/node_modules/dep/active.mjs",
      "/project/node_modules/dep/fallback.mjs",
    ]);
  });

  it("fails a specifier only when no reachable set resolves it", async () => {
    await traceProjectDependencies("/project", "dist/server.mjs");
    const options = nodeFileTrace.mock.calls[0][1];
    const job = { conditions: [] as string[] };
    nftResolve.mockImplementation(async (_id, _parent, passedJob) => {
      const conditions = (passedJob as { conditions: string[] }).conditions;
      if (!conditions.includes("node-addons")) {
        throw new Error("no fallback branch");
      }
      return "/project/node_modules/dep/active.node.mjs";
    });
    await expect(
      options.resolve("dep", "/project/dist/server.mjs", job, false),
    ).resolves.toBe("/project/node_modules/dep/active.node.mjs");

    nftResolve.mockRejectedValue(new Error("not found"));
    // A relative specifier never takes the uninstalled-optional-package exit.
    await expect(
      options.resolve("./missing.js", "/project/dist/server.mjs", job, true),
    ).rejects.toThrow("not found");
  });
});

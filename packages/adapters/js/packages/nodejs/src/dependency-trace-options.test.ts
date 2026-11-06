import { beforeEach, describe, expect, it, vi } from "vitest";

// The behavioral trace tests in dependency-trace.test.ts need the real nft, so
// the option set — which is a PARITY decision, not an outcome — is pinned in its
// own file. On a Node >= 22 builder the real trace produces the same closure
// whether or not `moduleSyncCatchall` is passed, so only an assertion on the
// call itself catches a regression on every builder version.
const { nodeFileTrace } = vi.hoisted(() => ({ nodeFileTrace: vi.fn() }));
vi.mock("@vercel/nft", () => ({ nodeFileTrace, resolve: vi.fn() }));

const { traceProjectDependencies } = await import("./dependency-trace.js");

beforeEach(() => {
  nodeFileTrace.mockReset();
  nodeFileTrace.mockResolvedValue({
    fileList: new Set<string>(),
    warnings: new Set<Error>(),
  });
});

describe("traceProjectDependencies", () => {
  it("passes the widening flags Next and Vercel's Node builder both pass", async () => {
    await traceProjectDependencies("/project", "dist/server.mjs");

    expect(nodeFileTrace).toHaveBeenCalledTimes(1);
    const options = nodeFileTrace.mock.calls[0][1];
    expect(options.mixedModules).toBe(true);
    expect(options.moduleSyncCatchall).toBe(true);
  });

  it("passes no `conditions`, so the trace resolves as the Node runtime does", async () => {
    // nft defaults to ["node"], which is what this compute runs as. Naming a
    // condition here would select one branch of every conditional export and
    // drop the branch the runtime actually loads.
    await traceProjectDependencies("/project", "dist/server.mjs");

    const options = nodeFileTrace.mock.calls[0][1];
    expect(options.conditions).toBeUndefined();
  });
});

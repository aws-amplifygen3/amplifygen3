import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: vi.fn((m: any) => m),
}));
import { generateHostingManifest } from "../../src/opennext/createAmplifyBundle.js";
import { makeMockOptions } from "./helpers/mock-options.js";
import { setupManifestMocks } from "./helpers/setup-manifest-mocks.js";

describe("OpenNext manifest — draft mode", () => {
  beforeEach(() => vi.resetAllMocks());

  it("routes requests with the build's bypass cookie to the compute before the cache", () => {
    setupManifestMocks({
      config: {},
      prerenderManifest: { preview: { previewModeId: "abc123" } },
    });
    const manifest = generateHostingManifest(makeMockOptions(), "default");
    const draft = manifest.routes.find((r) => r.lifecycle === "preCache");
    expect(draft).toBeDefined();
    // Without the cookie the route is skipped; it has only a compute target.
    expect(draft!.fallback).toBeUndefined();
    expect(draft!.condition).toEqual({
      operationType: "Header",
      key: "cookie",
      value: "__prerender_bypass=abc123",
      operation: "Contains",
    });
    expect(draft!.target).toEqual({ kind: "compute", computeName: "default" });
    const re = new RegExp(draft!.source);
    expect(re.test("/lab/draft")).toBe(true);
    expect(re.test("/_next/static/chunks/a.js")).toBe(false);
    expect(re.test("/_next/image")).toBe(false);
  });

  it("emits no draft route without a prerender manifest", () => {
    setupManifestMocks({ config: {} });
    const manifest = generateHostingManifest(makeMockOptions(), "default");
    expect(manifest.routes.some((r) => r.lifecycle === "preCache")).toBe(false);
  });
});

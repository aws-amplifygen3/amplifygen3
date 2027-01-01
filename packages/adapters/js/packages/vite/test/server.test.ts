import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findProjectRoot, proxyEntries } from "../src/server.js";

describe("findProjectRoot", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-root-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("walks up to the nearest amplify config or package.json", () => {
    fs.writeFileSync(path.join(dir, "amplify.jsonc"), "{}");
    const client = path.join(dir, "client");
    fs.mkdirSync(client);
    expect(findProjectRoot(client)).toBe(dir);
  });

  it("prefers a parent amplify config over a nested package.json", () => {
    fs.writeFileSync(path.join(dir, "amplify.jsonc"), "{}");
    const app = path.join(dir, "client");
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, "package.json"), "{}");
    expect(findProjectRoot(app)).toBe(dir);
  });

  it("never climbs past a repository root looking for amplify configs", () => {
    fs.writeFileSync(path.join(dir, "amplify.jsonc"), "{}");
    const repo = path.join(dir, "repo");
    const app = path.join(repo, "apps", "web");
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(path.join(repo, ".git"));
    fs.writeFileSync(path.join(app, "package.json"), "{}");
    expect(findProjectRoot(app)).toBe(app);
  });

  it("falls back to the vite root when nothing is found", () => {
    const empty = path.join(dir, "a", "b");
    fs.mkdirSync(empty, { recursive: true });
    const isolated = findProjectRoot(empty);
    expect([empty, ...parents(empty)]).toContain(isolated);
  });
});

function parents(start: string): string[] {
  const out: string[] = [];
  let dir = start;
  for (;;) {
    const parent = path.dirname(dir);
    if (parent === dir) return out;
    out.push(parent);
    dir = parent;
  }
}

describe("proxyEntries", () => {
  const server = { name: "api", entrypoint: "s.mjs", routes: ["/api"] };

  it("matches the prefix, its subpaths and a query string, never a sibling", () => {
    const [key] = Object.keys(proxyEntries(server, 4000));
    const regex = new RegExp(key);
    expect(regex.test("/api")).toBe(true);
    expect(regex.test("/api/items")).toBe(true);
    expect(regex.test("/api?limit=1")).toBe(true);
    expect(regex.test("/api/items?limit=1")).toBe(true);
    expect(regex.test("/apifoo")).toBe(false);
  });

  it("normalizes a trailing-slash declaration like the deployed route", () => {
    const [key] = Object.keys(
      proxyEntries({ ...server, routes: ["/api/"] }, 4000),
    );
    expect(key).toBe("^/api(?:[/?]|$)");
  });

  it("yields no proxy entry for a root route (the page-server middleware owns it)", () => {
    expect(
      Object.keys(proxyEntries({ ...server, routes: ["/"] }, 4000)),
    ).toEqual([]);
  });
});

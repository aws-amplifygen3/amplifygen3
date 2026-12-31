import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { patchViewerHost } from "../../src/opennext/adapter/compute_generator.js";

/** A standalone server.js reduced to what the patch anchors on. */
const SERVER_JS = `
const nextConfig = { experimental: { ppr: false } };
process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig);
const S = require('next/dist/server/next-server').default;
const s = new S(); s.fetchHostname = 'localhost'; s.attachRequestMeta();
console.log(JSON.stringify({ trust: JSON.parse(process.env.__NEXT_PRIVATE_STANDALONE_CONFIG).experimental, during: s.seen === undefined, after: s.fetchHostname }));
`;

describe("patchViewerHost (OpenNext standalone server.js)", () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function layout(nextServer: string) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-host-"));
    const nextDir = path.join(dir, "node_modules", "next", "dist", "server");
    fs.mkdirSync(nextDir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "node_modules", "next", "package.json"),
      JSON.stringify({ name: "next", main: "./dist/server/next.js" }),
    );
    fs.writeFileSync(path.join(nextDir, "next.js"), "");
    fs.writeFileSync(path.join(nextDir, "next-server.js"), nextServer);
    fs.writeFileSync(path.join(dir, "server.js"), SERVER_JS);
    return path.join(dir, "server.js");
  }

  it("sets trustHostHeader and clears fetchHostname while attachRequestMeta runs", () => {
    const serverJs = layout(
      "module.exports = { default: class { attachRequestMeta() { this.seen = this.fetchHostname; } } };",
    );
    patchViewerHost(serverJs);
    patchViewerHost(serverJs); // idempotent
    expect(
      fs.readFileSync(serverJs, "utf-8").split("amplify:viewer-host").length,
    ).toBe(2);
    const r = spawnSync(process.execPath, ["server.js"], {
      cwd: dir,
      encoding: "utf-8",
    });
    expect(JSON.parse(r.stdout.trim().split("\n").pop()!)).toEqual({
      trust: { ppr: false, trustHostHeader: true },
      during: true,
      after: "localhost",
    });
  });

  it("warns and keeps running when attachRequestMeta is missing", () => {
    const serverJs = layout(
      "module.exports = { default: class { attachRequestMeta() {} } };".replace(
        "attachRequestMeta() {}",
        "noop() {}",
      ),
    );
    patchViewerHost(serverJs);
    const r = spawnSync(process.execPath, ["-e", "require('./server.js')"], {
      cwd: dir,
      encoding: "utf-8",
    });
    expect(r.stderr).toContain("no attachRequestMeta");
  });

  it("fails loudly when the config anchor is absent", () => {
    layout("module.exports = { default: class {} };");
    fs.writeFileSync(path.join(dir, "server.js"), "console.log('no anchor');");
    expect(() => patchViewerHost(path.join(dir, "server.js"))).toThrow(
      /viewer host patch failed/,
    );
  });

  it("clears __NEXT_PRIVATE_ORIGIN so action redirects re-enter the edge", () => {
    // Security regression guard for the Next 15.5 (OpenNext) server-action
    // redirect login bypass: Next renders an app-relative action redirect
    // in-process by fetching __NEXT_PRIVATE_ORIGIN (which startServer sets to
    // this compute's own localhost) or, on 15.5, the request Host. That inner
    // fetch skips the middleware compute. The patch must delete
    // __NEXT_PRIVATE_ORIGIN after startServer so Next falls back to the viewer
    // origin and the inner fetch re-enters the edge where middleware runs.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-host-origin-"));
    const nextDir = path.join(dir, "node_modules", "next", "dist", "server");
    fs.mkdirSync(nextDir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "node_modules", "next", "package.json"),
      JSON.stringify({ name: "next", main: "./dist/server/next.js" }),
    );
    fs.writeFileSync(path.join(nextDir, "next.js"), "");
    fs.writeFileSync(
      path.join(nextDir, "next-server.js"),
      "module.exports = { default: class { attachRequestMeta() {} } };",
    );
    // A standalone server.js that sets the private origin (as the real listening
    // handler does), then simulates an incoming request by calling the patched
    // attachRequestMeta and reports the origin value seen during that request.
    const serverJs = [
      "const nextConfig = { experimental: { ppr: false } };",
      "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig);",
      "const S = require('next/dist/server/next-server').default;",
      "process.env.__NEXT_PRIVATE_ORIGIN = 'http://127.0.0.1:3000';",
      "const s = new S();",
      "s.attachRequestMeta();", // per-request clear fires here
      "console.log(JSON.stringify({ origin: process.env.__NEXT_PRIVATE_ORIGIN ?? null }));",
    ].join("\n");
    const serverPath = path.join(dir, "server.js");
    fs.writeFileSync(serverPath, serverJs);
    patchViewerHost(serverPath);

    const patched = fs.readFileSync(serverPath, "utf-8");
    expect(patched).toContain("delete process.env.__NEXT_PRIVATE_ORIGIN");

    const r = spawnSync(process.execPath, ["server.js"], {
      cwd: dir,
      encoding: "utf-8",
    });
    expect(JSON.parse(r.stdout.trim().split("\n").pop()!)).toEqual({
      origin: null,
    });
  });
});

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
});

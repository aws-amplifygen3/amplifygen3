import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundleComputeProxyEntrypoint } from "../../src/opennext/adapter/compute_generator.js";

/**
 * Next's standalone server, as patched by OpenNext, reads request context from
 * `globalThis.__openNextAls` on every App Router render. OpenNext's own request
 * handler creates that store; this compute serves through the standalone
 * server, so the entrypoint has to.
 */
const STUB_SERVER = `
const http = require("node:http");
http.createServer((req, res) => {
  try {
    // The expression OpenNext's patchNextServer writes into getInternalWaitUntil.
    const waitUntil = globalThis.__openNextAls.getStore()?.waitUntil;
    res.end(JSON.stringify({ ok: true, waitUntil: typeof waitUntil }));
  } catch (e) {
    res.statusCode = 500;
    res.end(JSON.stringify({ ok: false, error: String(e) }));
  }
}).listen(Number(process.env.PORT), process.env.HOSTNAME);
`;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

describe("OpenNext compute entrypoint", () => {
  let dir: string;
  let child: ReturnType<typeof spawn> | undefined;
  afterEach(() => {
    child?.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("creates the request-context store before Next's standalone server loads", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opennext-entry-"));
    fs.writeFileSync(path.join(dir, "server.js"), STUB_SERVER);
    await bundleComputeProxyEntrypoint(dir);
    const port = await freePort();
    child = spawn(process.execPath, ["index.js"], {
      cwd: dir,
      env: { ...process.env, AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr += d));

    let body: { ok: boolean; waitUntil?: string; error?: string } | undefined;
    for (let i = 0; i < 100 && !body; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/page`);
        body = (await res.json()) as typeof body;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    expect(body, stderr).toBeDefined();
    expect(body!.ok, body!.error).toBe(true);
    // Outside a run() the store is empty and Next falls back to its default.
    expect(body!.waitUntil).toBe("undefined");
  }, 30_000);
});

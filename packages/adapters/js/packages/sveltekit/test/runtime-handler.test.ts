import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const HANDLER = fileURLToPath(
  new URL("../src/runtime/handler.js", import.meta.url),
);

const STUB_SERVER = `export class Server {
  async init() {}
  async respond(request) {
    return new Response(request.url);
  }
}
`;

let dir: string;
let child: ChildProcess | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "sveltekit-handler-"));
  mkdirSync(path.join(dir, "server"));
  writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(path.join(dir, "server", "index.js"), STUB_SERVER);
  writeFileSync(
    path.join(dir, "server", "manifest.js"),
    "export const manifest = {};\n",
  );
  copyFileSync(HANDLER, path.join(dir, "handler.js"));
});

afterEach(() => {
  child?.kill("SIGKILL");
  child = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function startHandler(): Promise<number> {
  const port = await freePort();
  child = spawn(process.execPath, ["handler.js"], {
    cwd: dir,
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve) => {
    child?.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening")) resolve();
    });
  });
  return port;
}

describe("handler.js request URL", () => {
  it("uses the forwarded host and scheme, so the CSRF origin check matches the viewer", async () => {
    const port = await startHandler();

    const response = await fetch(`http://127.0.0.1:${port}/login`, {
      method: "POST",
      headers: {
        "x-forwarded-host": "app.example.com",
        "x-forwarded-proto": "https",
      },
      body: "a=1",
    });

    expect(await response.text()).toBe("https://app.example.com/login");
  });

  it("falls back to the Host header without forwarded headers", async () => {
    const port = await startHandler();

    const response = await fetch(`http://127.0.0.1:${port}/login`);

    expect(await response.text()).toBe(`http://127.0.0.1:${port}/login`);
  });
});

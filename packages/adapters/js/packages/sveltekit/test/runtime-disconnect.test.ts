import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const HANDLER = fileURLToPath(
  new URL("../src/runtime/handler.js", import.meta.url),
);
const STUB = `
const states = new Map();
export class Server {
  async init() {}
  async respond(request) {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    if (url.pathname === '/stats') return Response.json(states.get(id) ?? null);
    const state = { produced: 0, cancelled: false, aborted: request.signal.aborted };
    states.set(id, state);
    request.signal.addEventListener('abort', () => { state.aborted = true; });
    if (url.pathname === '/empty') return new Response(null, {status: 204});
    if (url.pathname === '/late') await new Promise(r => setTimeout(r, 150));
    let timer;
    const stream = new ReadableStream({
      start(controller) {
        timer = setInterval(() => {
          controller.enqueue(new TextEncoder().encode('chunk\\n'));
          state.produced++;
          if (state.produced === (url.pathname === '/complete' ? 3 : 100)) {
            clearInterval(timer); controller.close();
          }
        }, 10);
      },
      cancel() {
        state.cancelled = true; clearInterval(timer);
        if (url.pathname === '/reject') return Promise.reject(new Error('cancel failed'));
      }
    });
    return new Response(stream);
  }
}
`;
let directory: string;
let child: ChildProcess;
let origin: string;
let stderr: string;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "sk-disconnect-"));
  mkdirSync(path.join(directory, "server"));
  writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
  writeFileSync(path.join(directory, "server/index.js"), STUB);
  writeFileSync(
    path.join(directory, "server/manifest.js"),
    "export const manifest = {};",
  );
  copyFileSync(HANDLER, path.join(directory, "handler.js"));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  origin = `http://127.0.0.1:${port}`;
  stderr = "";
  child = spawn(process.execPath, ["handler.js"], {
    cwd: directory,
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk) => {
    stderr += chunk;
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Handler did not start: ${stderr}`)),
      5000,
    );
    child.once("error", reject);
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(stderr));
    });
    child.stdout!.on("data", (chunk) => {
      if (chunk.toString().includes("listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
});
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    child.kill("SIGKILL");
    await exited;
  }
  rmSync(directory, { recursive: true, force: true });
});

async function stats(id: string) {
  const response = await fetch(`${origin}/stats?id=${id}`);
  return response.json();
}

function disconnectAfterChunk(route: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = get(`${origin}${route}`, (response) => {
      response.once("data", () => {
        response.destroy();
        request.destroy();
        resolve();
      });
      response.on("error", reject);
    });
    request.on("error", reject);
  });
}

describe("handler.js client disconnect", () => {
  it.each(["/stream", "/reject"])(
    "cancels %s and aborts its request without an unhandled rejection",
    async (route) => {
      await disconnectAfterChunk(`${route}?id=stream`);
      await expect
        .poll(() => stats("stream"))
        .toMatchObject({ cancelled: true, aborted: true });
      const state = await stats("stream");
      await delay(50);
      expect(await stats("stream")).toEqual(state);
      expect(child.exitCode).toBeNull();
      expect(stderr).not.toContain("cancel failed");
    },
  );

  it("cancels a response returned after the client has already disconnected", async () => {
    const request = get(`${origin}/late?id=late`);
    request.on("error", () => {});
    await expect.poll(() => stats("late")).not.toBeNull();
    request.destroy();
    await expect
      .poll(() => stats("late"))
      .toMatchObject({ cancelled: true, aborted: true });
    const state = await stats("late");
    await delay(50);
    expect(await stats("late")).toEqual(state);
  });

  it("does not abort or cancel a response that completed normally", async () => {
    const response = await fetch(`${origin}/complete?id=complete`);
    expect(await response.text()).toBe("chunk\nchunk\nchunk\n");
    await delay(30);
    expect(await stats("complete")).toEqual({
      produced: 3,
      cancelled: false,
      aborted: false,
    });
  });

  it("does not abort a bodyless response after normal completion", async () => {
    const response = await fetch(`${origin}/empty?id=empty`);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    await delay(30);
    expect(await stats("empty")).toEqual({
      produced: 0,
      cancelled: false,
      aborted: false,
    });
  });
});

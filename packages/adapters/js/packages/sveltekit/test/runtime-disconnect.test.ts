import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { get, type ClientRequest, type IncomingMessage } from "node:http";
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
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
const states = new Map();
const responses = new Map();
const createServer = http.createServer;
// Force a false write for small chunks, independently of OS socket buffer sizes.
// Real packed-app tests separately exercise actual socket backpressure.
http.createServer = (listener) => createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/blocked')) {
    const id = url.searchParams.get('id');
    responses.set(id, res);
    const write = res.write;
    res.write = function (...args) {
      write.apply(this, args);
      const state = states.get(id);
      state.writes = (state.writes ?? 0) + 1;
      if (url.pathname === '/blocked-race' && state.writes === 1) {
        res.emit('close');
        res.destroy();
      }
      return false;
    };
  }
  listener(req, res);
});
syncBuiltinESMExports();
export class Server {
  async init() {}
  async respond(request) {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    if (url.pathname === '/stats') {
      const state = states.get(id);
      const response = responses.get(id);
      return Response.json(state ? {
        ...state,
        ...(response ? {
          drainListeners: response.listenerCount('drain'),
          errorListeners: response.listenerCount('error'),
        } : {}),
      } : null);
    }
    if (url.pathname === '/release' || url.pathname === '/fail') {
      const response = responses.get(id);
      if (url.pathname === '/release') response.emit('drain');
      else response.emit('error', new Error('socket failed'));
      return new Response('ok');
    }
    const state = { produced: 0, cancelled: false, aborted: request.signal.aborted };
    states.set(id, state);
    request.signal.addEventListener('abort', () => { state.aborted = true; });
    if (url.pathname.startsWith('/blocked')) {
      return new Response(new ReadableStream({
        pull(controller) {
          if (url.pathname === '/blocked-body-error' && state.produced === 1)
            throw new Error('body failed');
          if (state.produced === 8) { controller.close(); return; }
          state.produced++;
          controller.enqueue(new TextEncoder().encode('chunk\\n'));
        },
        cancel() {
          state.cancelled = true;
          if (url.pathname === '/blocked-reject')
            return Promise.reject(new Error('cancel failed'));
        },
      }));
    }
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
let pendingRequest: ClientRequest | undefined;
let pendingResponse: IncomingMessage | undefined;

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
  pendingRequest = undefined;
  pendingResponse = undefined;
  child = spawn(
    process.execPath,
    ["--unhandled-rejections=strict", "handler.js"],
    {
      cwd: directory,
      env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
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
  pendingResponse?.destroy();
  pendingRequest?.destroy();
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

function openBlocked(route: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    pendingRequest = get(`${origin}${route}?id=blocked`, (response) => {
      pendingResponse = response;
      response.pause();
      response.on("error", () => {});
      resolve(response);
    });
    pendingRequest.on("error", reject);
  });
}

async function body(response: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of response) text += chunk.toString();
  return text;
}

async function control(action: "release" | "fail") {
  await (await fetch(`${origin}/${action}?id=blocked`)).text();
}

describe("handler.js response backpressure", () => {
  it("paces reads across repeated drain waits and completes without aborting", async () => {
    const response = await openBlocked("/blocked");
    await expect
      .poll(() => stats("blocked"))
      .toMatchObject({
        writes: 1,
        drainListeners: 1,
        cancelled: false,
        aborted: false,
      });
    expect((await stats("blocked")).produced).toBeLessThanOrEqual(2);
    for (let written = 1; written <= 8; written++) {
      await expect
        .poll(() => stats("blocked"))
        .toMatchObject({
          writes: written,
          drainListeners: 1,
        });
      await control("release");
    }
    expect(await body(response)).toBe("chunk\n".repeat(8));
    await expect
      .poll(() => stats("blocked"))
      .toMatchObject({
        produced: 8,
        cancelled: false,
        aborted: false,
        drainListeners: 0,
        errorListeners: 0,
      });
  });

  it.each(["/blocked", "/blocked-reject"])(
    "interrupts a drain wait and cleans listeners after disconnect at %s",
    async (route) => {
      await openBlocked(route);
      await expect
        .poll(() => stats("blocked"))
        .toMatchObject({ drainListeners: 1 });
      pendingResponse!.destroy();
      pendingRequest!.destroy();
      await expect
        .poll(() => stats("blocked"))
        .toMatchObject({
          cancelled: true,
          aborted: true,
          drainListeners: 0,
          errorListeners: 0,
        });
      const state = await stats("blocked");
      await delay(30);
      expect(await stats("blocked")).toEqual(state);
      expect(child.exitCode).toBeNull();
      expect(stderr).not.toMatch(/cancel failed|AbortError/);
    },
  );

  it("interrupts a drain wait on a response error", async () => {
    await openBlocked("/blocked");
    await expect
      .poll(() => stats("blocked"))
      .toMatchObject({ drainListeners: 1 });
    await control("fail");
    await expect
      .poll(() => stats("blocked"))
      .toMatchObject({
        cancelled: true,
        aborted: true,
        drainListeners: 0,
        errorListeners: 0,
      });
    expect(child.exitCode).toBeNull();
    expect(stderr).not.toContain("AbortError");
  });

  it("handles a close between the write and drain-listener registration", async () => {
    pendingRequest = get(`${origin}/blocked-race?id=blocked`);
    pendingRequest.on("error", () => {});
    await expect
      .poll(() => stats("blocked"))
      .toMatchObject({
        cancelled: true,
        aborted: true,
        drainListeners: 0,
        errorListeners: 0,
      });
    expect(child.exitCode).toBeNull();
    expect(stderr).not.toContain("AbortError");
  });

  it("still reports a genuine body failure after a drain wait", async () => {
    const response = await openBlocked("/blocked-body-error");
    await expect
      .poll(() => stats("blocked"))
      .toMatchObject({ drainListeners: 1 });
    await control("release");
    expect(await body(response)).toContain("Internal Server Error");
    await expect.poll(() => stderr).toContain("body failed");
    await expect
      .poll(() => stats("blocked"))
      .toMatchObject({
        aborted: false,
        drainListeners: 0,
        errorListeners: 0,
      });
  });
});

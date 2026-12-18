import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const { servers } = vi.hoisted(() => ({ servers: [] as http.Server[] }));
vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  return {
    ...actual,
    createServer: ((...args: Parameters<typeof actual.createServer>) => {
      const server = actual.createServer(...args);
      servers.push(server);
      return server;
    }) as typeof actual.createServer,
  };
});
const { startServer } = await import("../src/runtime/server");
import type { AstroApp } from "../src/runtime/server";

const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function serve(response: Response | (() => Promise<Response>)) {
  vi.stubEnv("HOST", "127.0.0.1");
  vi.stubEnv("PORT", "0");
  startServer({
    match: () => ({ type: "endpoint" }),
    render: async () =>
      typeof response === "function" ? response() : response,
  } as unknown as AstroApp);
  const server = servers[servers.length - 1];
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}/stream` };
}

function producer(rejectCancel = false) {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn(() => {
    if (rejectCancel) return Promise.reject(new Error("cleanup failed"));
  });
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel,
  });
  cleanups.push(() => {
    try {
      controller.close();
    } catch {
      // The runtime may already have cancelled or errored the stream.
    }
  });
  return { body, cancel, send: () => controller.enqueue(new Uint8Array([65])) };
}

describe("startServer streaming responses", () => {
  it.each([false, true])(
    "cancels after the client leaves, including rejecting cleanup (%s)",
    async (rejectCancel) => {
      const source = producer(rejectCancel);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const { url } = await serve(new Response(source.body));
      const request = http.get(url);
      request.on("error", () => {});
      await vi.waitFor(() => expect(source.body.locked).toBe(true));
      const received = new Promise<void>((resolve) => {
        request.once("response", (response) => {
          response.on("error", () => {});
          response.once("data", () => {
            response.destroy();
            request.destroy();
            resolve();
          });
        });
      });
      source.send();
      await received;
      await vi.waitFor(() => expect(source.cancel).toHaveBeenCalledTimes(1), {
        timeout: 500,
      });
      await vi.waitFor(() => expect(source.body.locked).toBe(false));
      expect(errors).not.toHaveBeenCalled();
    },
  );

  it("cancels a pending read before the first chunk", async () => {
    const source = producer();
    const { url } = await serve(new Response(source.body));
    const request = http.get(url);
    request.on("error", () => {});
    await vi.waitFor(() => expect(source.body.locked).toBe(true));
    request.destroy();
    await vi.waitFor(() => expect(source.cancel).toHaveBeenCalledTimes(1), {
      timeout: 500,
    });
    await vi.waitFor(() => expect(source.body.locked).toBe(false));
  });

  it("cancels a response prepared after the client has already left", async () => {
    const source = producer();
    let respond!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => (respond = resolve));
    const render = vi.fn(() => pending);
    const { server, url } = await serve(render);
    let closed!: Promise<void>;
    server.on("request", (_request, response) => {
      closed = new Promise((resolve) => response.once("close", resolve));
    });
    const request = http.get(url);
    request.on("error", () => {});
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    request.destroy();
    await closed;
    respond(new Response(source.body));
    await vi.waitFor(() => expect(source.cancel).toHaveBeenCalledTimes(1), {
      timeout: 500,
    });
    expect(source.body.locked).toBe(false);
  });

  it("delivers every chunk, status and separate cookies on normal completion", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first"));
        controller.enqueue(new TextEncoder().encode("second"));
        controller.close();
      },
      cancel,
    });
    const headers = new Headers({ "content-type": "text/plain" });
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Path=/");
    const { url } = await serve(new Response(body, { status: 202, headers }));
    const response = await fetch(url);
    expect(response.status).toBe(202);
    expect(response.headers.getSetCookie()).toEqual([
      "a=1; Path=/",
      "b=2; Path=/",
    ]);
    expect(await response.text()).toBe("firstsecond");
    await vi.waitFor(() => expect(body.locked).toBe(false));
    expect(cancel).not.toHaveBeenCalled();
  });

  it("stops reading ahead when the client applies backpressure", async () => {
    let produced = 0;
    const cancel = vi.fn();
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          produced++;
          controller.enqueue(chunk);
          if (produced === 64) controller.close();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const { url } = await serve(new Response(body));
    const request = http.get(url);
    request.on("error", () => {});
    const response = await new Promise<http.IncomingMessage>((resolve) =>
      request.once("response", resolve),
    );
    response.on("error", () => {});
    response.pause();
    await delay(100);
    expect(produced).toBeLessThan(64);
    response.destroy();
    request.destroy();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(body.locked).toBe(false));
  });

  it("logs a genuine body error and releases its reader", async () => {
    const failure = new Error("body failed");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(failure);
      },
    });
    const { url } = await serve(new Response(body));
    await fetch(url).then(
      (response) => response.text().catch(() => {}),
      () => {},
    );
    expect(errors).toHaveBeenCalledWith("Request error:", failure);
    await vi.waitFor(() => expect(body.locked).toBe(false));
  });

  it("ends a bodyless HEAD response", async () => {
    const { url } = await serve(new Response(null, { status: 204 }));
    const response = await fetch(url, { method: "HEAD" });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });
});

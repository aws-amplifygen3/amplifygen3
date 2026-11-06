import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { SSRManifest } from "astro";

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

vi.mock("astro/app", () => ({
  App: class {
    match() {
      return { type: "page" };
    }
    async render(request: Request) {
      return new Response(request.url);
    }
  },
}));

const { start } = await import("../src/runtime/server");

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  vi.unstubAllEnvs();
});

async function urlSeenByApp(headers: http.OutgoingHttpHeaders) {
  vi.stubEnv("HOST", "127.0.0.1");
  vi.stubEnv("PORT", "0");
  start({} as SSRManifest);
  const server = servers[servers.length - 1];
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/form`, {
    method: "POST",
    headers: headers as Record<string, string>,
    body: "a=1",
  });
  return response.text();
}

describe("start() request URL", () => {
  it("uses the forwarded host and scheme, so an Origin check matches the viewer", async () => {
    const url = await urlSeenByApp({
      "x-forwarded-host": "app.example.com",
      "x-forwarded-proto": "https",
    });

    expect(url).toBe("https://app.example.com/form");
  });

  it("falls back to HOST and PORT without forwarded headers", async () => {
    const url = await urlSeenByApp({});

    expect(url).toBe("http://127.0.0.1:0/form");
  });
});

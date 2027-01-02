import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    match(request: Request) {
      return new URL(request.url).pathname === "/missing"
        ? undefined
        : { type: "page" };
    }
    async render(
      request: Request,
      options: { clientAddress?: string; locals?: unknown },
    ) {
      return Response.json({
        address:
          options.clientAddress ??
          Reflect.get(request, Symbol.for("astro.clientAddress")),
        locals: options.locals,
      });
    }
  },
}));
const { start } = await import("../src/runtime/server");
const { createAstroMiddlewareFn, LOCALS_HEADER, setSigningKeyForTests } =
  await import("../src/runtime/astro-middleware");
const { createHandler } = await import("../src/runtime/middleware-adapter");
const { createMiddlewareHttpServer } =
  await import("../src/runtime/middleware-http-server");
beforeEach(() => {
  setSigningKeyForTests("client-address-test-key");
  vi.stubEnv("HOST", "127.0.0.1");
  vi.stubEnv("PORT", "0");
  vi.stubEnv("AWS_LAMBDA_RUNTIME_API", "");
});
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  setSigningKeyForTests(undefined as unknown as null);
  vi.unstubAllEnvs();
});
async function origin(server: http.Server) {
  if (!server.listening)
    await new Promise<void>((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function startApp() {
  start({} as SSRManifest);
  return origin(servers[servers.length - 1]);
}

describe("Astro client address at the HTTP boundary", () => {
  it.each(["/page", "/missing"])(
    "provides the peer to render options for %s",
    async (path) => {
      const url = await startApp();
      const response = await fetch(url + path);
      expect((await response.json()).address).toBe("127.0.0.1");
    },
  );
  it("does not turn arbitrary forwarding headers into the local peer address", async () => {
    const url = await startApp();
    const response = await fetch(url + "/page", {
      headers: {
        "x-forwarded-for": "198.51.100.23",
        "x-real-ip": "198.51.100.24",
        "cloudfront-viewer-address": "198.51.100.25:1234",
      },
    });
    expect((await response.json()).address).toBe("127.0.0.1");
  });
  it("captures the peer before consuming a POST body", async () => {
    const url = await startApp();
    const response = await fetch(url + "/page", {
      method: "POST",
      body: "payload",
    });
    expect(response.status).toBe(200);
    expect((await response.json()).address).toBe("127.0.0.1");
  });
  it("passes the managed viewer address through render options", async () => {
    vi.stubEnv("AWS_LAMBDA_RUNTIME_API", "runtime:9001");
    const url = await startApp();
    const response = await fetch(url + "/page", {
      headers: {
        "cloudfront-viewer-address": "[2001:db8::1]:1234",
        "x-forwarded-for": "198.51.100.23",
      },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).address).toBe("2001:db8::1");
  });
  it("does not infer forwarding headers when no transport metadata exists", async () => {
    const middleware = createAstroMiddlewareFn((context) =>
      Response.json({ address: context.clientAddress }),
    );
    await expect(
      middleware(
        new Request("http://localhost/page", {
          headers: { "x-forwarded-for": "198.51.100.23" },
        }),
      ),
    ).rejects.toThrow("Client address is unavailable");
  });
  it("retains the address when signed locals require cloning the Request", async () => {
    const outgoing = await createAstroMiddlewareFn((context, next) => {
      context.locals.note = "from-edge";
      return next();
    })(new Request("http://localhost/page"));
    const value = outgoing.headers.get(`x-middleware-request-${LOCALS_HEADER}`);
    expect(value).toBeTruthy();
    const url = await startApp();
    const response = await fetch(url + "/page", {
      headers: { [LOCALS_HEADER]: value! },
    });
    expect(await response.json()).toEqual({
      address: "127.0.0.1",
      locals: { note: "from-edge" },
    });
  });
  it("passes the peer through the edge translator's clone into Astro context", async () => {
    const handler = createHandler(
      createAstroMiddlewareFn((context) =>
        Response.json({ address: context.clientAddress }),
      ),
    );
    const server = createMiddlewareHttpServer(handler, {
      healthPath: "/health",
    });
    server.listen(0, "127.0.0.1");
    const url = await origin(server);
    const response = await fetch(url + "/page", {
      headers: { "x-forwarded-for": "198.51.100.23" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ address: "127.0.0.1" });
  });
});

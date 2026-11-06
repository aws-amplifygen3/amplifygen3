import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import {
  createMiddlewareHttpServer,
  startMiddlewareHttpServer,
  type FetchHandler,
} from "../../src/opennext/runtime/middleware-http-server.js";

const HEALTH_PATH = "/__amplify_middleware_health";

async function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo | null;
      if (!address) return reject(new Error("no address"));
      resolve(address.port);
    });
  });
}

async function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function request(
  port: number,
  pathname: string,
  init?: RequestInit,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${pathname}`, init);
}

describe("createMiddlewareHttpServer — health path", () => {
  const startedServers: Server[] = [];
  afterEach(async () => {
    await Promise.all(startedServers.splice(0).map(close));
  });

  it("returns 200 on the configured health path without invoking the handler", async () => {
    const handler = vi.fn<FetchHandler>();
    const server = createMiddlewareHttpServer(handler, {
      healthPath: HEALTH_PATH,
    });
    startedServers.push(server);
    const port = await listen(server);

    const res = await request(port, HEALTH_PATH);

    expect(res.status).toBe(200);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("createMiddlewareHttpServer — handler invocation", () => {
  const startedServers: Server[] = [];
  afterEach(async () => {
    await Promise.all(startedServers.splice(0).map(close));
  });

  it("invokes handler with a Fetch Request and writes the Response back", async () => {
    const handler: FetchHandler = async (req) => {
      expect(req.method).toBe("GET");
      expect(new URL(req.url).pathname).toBe("/api/hello");
      return new Response(null, {
        status: 200,
        headers: {
          "x-amplify-middleware-result": "unmodifiedRequest",
          "x-custom": "1",
        },
      });
    };
    const server = createMiddlewareHttpServer(handler, {
      healthPath: HEALTH_PATH,
    });
    startedServers.push(server);
    const port = await listen(server);

    const res = await request(port, "/api/hello");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
    expect(res.headers.get("x-custom")).toBe("1");
  });

  it("preserves multiple Set-Cookie headers from the handler", async () => {
    const handler: FetchHandler = async () => {
      const headers = new Headers();
      headers.append("Set-Cookie", "a=1; Path=/");
      headers.append("Set-Cookie", "b=2; Path=/");
      headers.set("x-amplify-middleware-result", "modifiedRequest");
      return new Response(null, { status: 200, headers });
    };
    const server = createMiddlewareHttpServer(handler, {
      healthPath: HEALTH_PATH,
    });
    startedServers.push(server);
    const port = await listen(server);

    const res = await request(port, "/");

    // getSetCookie is available on the Fetch Response headers in Node 20+.
    const cookies = res.headers.getSetCookie();
    expect(cookies).toEqual(
      expect.arrayContaining(["a=1; Path=/", "b=2; Path=/"]),
    );
  });

  it.each(["POST", "PUT"])(
    "forwards request body for %s requests",
    async (method) => {
      const handler: FetchHandler = async (req) => {
        const body = await req.text();
        return new Response(body, {
          status: 200,
          headers: { "x-amplify-middleware-result": "unmodifiedRequest" },
        });
      };
      const server = createMiddlewareHttpServer(handler, {
        healthPath: HEALTH_PATH,
      });
      startedServers.push(server);
      const port = await listen(server);

      const res = await request(port, "/api/submit", {
        method,
        body: '{"key":"value"}',
        headers: { "content-type": "application/json" },
      });

      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"key":"value"}');
    },
  );

  it.each(["GET", "HEAD"])(
    "does not include body for %s requests",
    async (method) => {
      const handler: FetchHandler = async (req) => {
        expect(req.body).toBeNull();
        return new Response(null, {
          status: 200,
          headers: { "x-amplify-middleware-result": "unmodifiedRequest" },
        });
      };
      const server = createMiddlewareHttpServer(handler, {
        healthPath: HEALTH_PATH,
      });
      startedServers.push(server);
      const port = await listen(server);

      const res = await request(port, "/api/hello", { method });
      expect(res.status).toBe(200);
    },
  );

  it("returns 500 with x-amplify-middleware-result when the handler throws", async () => {
    const handler: FetchHandler = async () => {
      throw new Error("boom");
    };
    const server = createMiddlewareHttpServer(handler, {
      healthPath: HEALTH_PATH,
    });
    startedServers.push(server);
    const port = await listen(server);

    const res = await request(port, "/");

    expect(res.status).toBe(500);
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "earlyResponse",
    );
  });
});

describe("createMiddlewareHttpServer — request URL host resolution", () => {
  const startedServers: Server[] = [];
  afterEach(async () => {
    await Promise.all(startedServers.splice(0).map(close));
  });

  async function urlSeenByHandler(
    pathname: string,
    headers: Record<string, string>,
  ): Promise<{ url: string; port: number }> {
    let seenUrl = "";
    const handler: FetchHandler = async (req) => {
      seenUrl = req.url;
      return new Response(null, {
        status: 200,
        headers: { "x-amplify-middleware-result": "unmodifiedRequest" },
      });
    };
    const server = createMiddlewareHttpServer(handler, {
      healthPath: HEALTH_PATH,
    });
    startedServers.push(server);
    const port = await listen(server);

    await request(port, pathname, { headers });
    return { url: seenUrl, port };
  }

  it("uses x-forwarded-host over the Host header", async () => {
    // fetch sets Host to the connection target (127.0.0.1:<port>), so both
    // headers reach the server and this asserts x-forwarded-host takes precedence.
    const { url } = await urlSeenByHandler("/dashboard", {
      "x-forwarded-host": "shop.example.com",
    });
    expect(new URL(url).host).toBe("shop.example.com");
    expect(new URL(url).pathname).toBe("/dashboard");
  });

  it("uses x-forwarded-proto for the scheme", async () => {
    const { url } = await urlSeenByHandler("/dashboard", {
      "x-forwarded-host": "shop.example.com",
      "x-forwarded-proto": "https",
    });
    expect(url).toBe("https://shop.example.com/dashboard");
  });

  it("falls back to the Host header when x-forwarded-host is absent", async () => {
    const { url, port } = await urlSeenByHandler("/dashboard", {});
    expect(new URL(url).host).toBe(`127.0.0.1:${port}`);
  });
});

describe("startMiddlewareHttpServer", () => {
  const startedServers: Server[] = [];
  afterEach(async () => {
    await Promise.all(startedServers.splice(0).map(close));
  });

  it("resolves once the port is listening and serves requests", async () => {
    const handler: FetchHandler = async () =>
      new Response(null, {
        status: 200,
        headers: { "x-amplify-middleware-result": "unmodifiedRequest" },
      });

    const server = await startMiddlewareHttpServer(handler, {
      port: 0,
      host: "127.0.0.1",
      healthPath: HEALTH_PATH,
    });
    startedServers.push(server);

    const address = server.address() as AddressInfo | null;
    expect(address).not.toBeNull();
    const res = await request(address!.port, "/anywhere");
    expect(res.status).toBe(200);
  });
});

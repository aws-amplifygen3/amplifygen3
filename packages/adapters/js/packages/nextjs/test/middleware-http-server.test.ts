import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import {
  createMiddlewareHttpServer,
  type FetchHandler,
} from "../src/runtime/middleware-http-server.js";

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

    await fetch(`http://127.0.0.1:${port}${pathname}`, { headers });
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

describe("createMiddlewareHttpServer — response bodies", () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await close(server);
    server = undefined;
  });

  it("streams a chunked early-response body to the client without buffering it first", async () => {
    const chunks = ["blocked ", "by ", "proxy"];
    server = createMiddlewareHttpServer(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const c of chunks)
                controller.enqueue(new TextEncoder().encode(c));
              controller.close();
            },
          }),
          {
            status: 401,
            headers: { "x-amplify-middleware-result": "earlyResponse" },
          },
        ),
      { healthPath: "/__health" },
    );
    const port = await listen(server);
    const res = await fetch(`http://127.0.0.1:${port}/lab/mw/block`);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("blocked by proxy");
  });
});

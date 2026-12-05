import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHandler } from "../src/runtime/middleware-adapter.js";
import { createMiddlewareHttpServer } from "../src/runtime/middleware-http-server.js";

const HEALTH_PATH = "/__amplify_middleware_health";

async function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo | null;
      if (address === null) {
        reject(new Error("no address"));
        return;
      }
      resolve(address.port);
    });
  });
}

async function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("createHandler — request body", () => {
  const post = (body: BodyInit) =>
    new Request("https://example.com/mw/body", { method: "POST", body });

  it("lets web-contract middleware read the request body", async () => {
    let seen = "";
    const handler = createHandler(
      async (request: Request) => {
        seen = await request.text();
        return null;
      },
      { contract: "web" },
    );

    const res = await handler(post('{"hello":"middleware"}'));

    expect(seen).toBe('{"hello":"middleware"}');
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });

  it("passes the body to adapter-contract middleware as bytes", async () => {
    let seen = "";
    let isBytes = false;
    const handler = createHandler(
      async (arg: { request: { body: BodyInit | null } }) => {
        isBytes = arg.request.body instanceof Uint8Array;
        seen = await new Response(arg.request.body).text();
        return { response: undefined };
      },
      { contract: "adapter" },
    );

    await handler(post("payload"));

    expect(seen).toBe("payload");
    expect(isBytes).toBe(true);
  });

  it("delivers a large body intact", async () => {
    const size = 8 * 1024 * 1024;
    const bytes = new Uint8Array(size).map((_, index) => index % 251);
    let length = 0;
    let sum = 0;
    const handler = createHandler(
      async (request: Request) => {
        const received = new Uint8Array(await request.arrayBuffer());
        length = received.length;
        sum = received.reduce((total, byte) => total + byte, 0);
        return null;
      },
      { contract: "web" },
    );

    await handler(post(bytes));

    expect(length).toBe(size);
    expect(sum).toBe(bytes.reduce((total, byte) => total + byte, 0));
  });

  it("reaches adapter-contract middleware through the auto fallback", async () => {
    let seen = "";
    const handler = createHandler(
      async (arg: {
        request: { url: string; body: ReadableStream | null };
      }) => {
        const url = arg.request.url;
        seen = `${new URL(url).pathname} ${await new Response(arg.request.body).text()}`;
        return { response: undefined };
      },
    );

    await handler(post("payload"));

    expect(seen).toBe("/mw/body payload");
  });

  it("reports the original error when middleware read the body before failing", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    let calls = 0;
    const handler = createHandler(async (request: Request) => {
      calls += 1;
      await request.text();
      throw new TypeError("Cannot read properties of undefined (reading 'x')");
    });

    const res = await handler(post("payload"));

    expect(calls).toBe(1);
    expect(res.status).toBe(500);
    consoleError.mockRestore();
  });

  it("reports the original error when middleware locked the body before failing", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const handler = createHandler(async (request: Request) => {
      request.body?.getReader();
      throw new TypeError("Cannot read properties of undefined (reading 'x')");
    });

    const res = await handler(post("payload"));

    expect(res.status).toBe(500);
    expect(String(consoleError.mock.calls[0]?.[1])).toContain("reading 'x'");
    consoleError.mockRestore();
  });

  it.each(["PUT", "PATCH", "DELETE"])(
    "passes a %s body to adapter-contract middleware",
    async (method) => {
      let seen = "";
      const handler = createHandler(
        async (arg: { request: { body: BodyInit | null } }) => {
          seen = await new Response(arg.request.body).text();
          return { response: undefined };
        },
        { contract: "adapter" },
      );

      await handler(
        new Request("https://example.com/mw/body", { method, body: "payload" }),
      );

      expect(seen).toBe("payload");
    },
  );

  it.each(["GET", "HEAD"])(
    "gives adapter-contract middleware no body for a %s request",
    async (method) => {
      let body: unknown = "unset";
      const handler = createHandler(
        async (arg: { request: { body: unknown } }) => {
          body = arg.request.body;
          return { response: undefined };
        },
        { contract: "adapter" },
      );

      await handler(new Request("https://example.com/mw/body", { method }));

      expect(body).toBeNull();
    },
  );

  it.each(["web", "adapter"] as const)(
    "answers when %s-contract middleware returns without reading a large body",
    async (contract) => {
      const handler = createHandler(
        async () => (contract === "adapter" ? { response: undefined } : null),
        { contract },
      );

      const res = await handler(post("x".repeat(2 * 1024 * 1024)));

      expect(res.headers.get("x-amplify-middleware-result")).toBe(
        "unmodifiedRequest",
      );
    },
  );

  it("delivers a multi-MiB body to adapter-contract middleware in full", async () => {
    let length = -1;
    const handler = createHandler(
      async (arg: { request: { body: Uint8Array | null } }) => {
        length = arg.request.body?.byteLength ?? 0;
        return { response: undefined };
      },
      { contract: "adapter" },
    );

    await handler(post("x".repeat(5 * 1024 * 1024)));

    expect(length).toBe(5 * 1024 * 1024);
  });

  it.each(["GET", "HEAD"])("gives a %s request no body", async (method) => {
    let body: ReadableStream<Uint8Array> | null | undefined;
    const handler = createHandler(
      (request: Request) => {
        body = request.body;
        return null;
      },
      { contract: "web" },
    );

    const res = await handler(
      new Request("https://example.com/mw/body", { method }),
    );

    expect(body).toBeNull();
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });

  it("keeps the request-header and url properties alongside the body", async () => {
    let seen: { url: string; method: string; type: string | null } | undefined;
    const handler = createHandler(
      async (request: Request) => {
        await request.text();
        seen = {
          url: request.url,
          method: request.method,
          type: request.headers.get("content-type"),
        };
        return null;
      },
      { contract: "web" },
    );

    await handler(
      new Request("https://example.com/mw/body", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );

    expect(seen).toEqual({
      url: "https://example.com/mw/body",
      method: "POST",
      type: "application/json",
    });
  });

  it("lets adapter-contract middleware build a Request from the body without duplex", async () => {
    let seen = "";
    const handler = createHandler(
      async (arg: {
        request: {
          url: string;
          method: string;
          body: BodyInit | null;
        };
      }) => {
        const rebuilt = new Request(arg.request.url, {
          method: arg.request.method,
          body: arg.request.body,
        });
        seen = await rebuilt.text();
        return { response: undefined };
      },
      { contract: "adapter" },
    );

    await handler(post("payload"));

    expect(seen).toBe("payload");
  });

  it("lets adapter-contract middleware build a Request from an empty POST body", async () => {
    let seen = "unset";
    const handler = createHandler(
      async (arg: {
        request: {
          url: string;
          method: string;
          body: BodyInit | null;
        };
      }) => {
        const rebuilt = new Request(arg.request.url, {
          method: arg.request.method,
          body: arg.request.body,
        });
        seen = await rebuilt.text();
        return { response: undefined };
      },
      { contract: "adapter" },
    );

    await handler(post(""));

    expect(seen).toBe("");
  });
});

describe("middleware HTTP server — request body", () => {
  const startedServers: Server[] = [];
  afterEach(async () => {
    await Promise.all(startedServers.splice(0).map(close));
  });

  it("delivers a POST body from the socket to the middleware", async () => {
    let seenLength = -1;
    let seenText = "";
    const handler = createHandler(
      async (request: Request) => {
        const text = await request.text();
        seenLength = text.length;
        seenText = text.slice(0, 16);
        return null;
      },
      { contract: "web" },
    );
    const server = createMiddlewareHttpServer(handler, {
      healthPath: HEALTH_PATH,
    });
    startedServers.push(server);
    const port = await listen(server);
    const body = "x".repeat(2 * 1024 * 1024);

    const res = await fetch(`http://127.0.0.1:${port}/mw/body`, {
      method: "POST",
      body,
    });

    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
    expect(seenLength).toBe(body.length);
    expect(seenText).toBe("xxxxxxxxxxxxxxxx");
  });
});

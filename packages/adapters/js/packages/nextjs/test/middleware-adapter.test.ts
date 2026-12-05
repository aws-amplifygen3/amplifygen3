import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHandler } from "../src/runtime/middleware-adapter.js";

describe("createHandler — web contract", () => {
  it("invokes middleware with a Request and translates a rewrite", async () => {
    const middleware = vi.fn(
      (_request: Request) =>
        new Response(null, {
          status: 200,
          headers: { "x-middleware-rewrite": "https://example.com/internal" },
        }),
    );
    const handler = createHandler(middleware, { contract: "web" });

    const res = await handler(new Request("https://example.com/page"));

    expect(middleware).toHaveBeenCalledOnce();
    expect(middleware.mock.calls[0][0]).toBeInstanceOf(Request);
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(res.headers.get("x-amplify-middleware-req-uri")).toBe("/internal");
  });

  it("returns unmodifiedRequest when middleware returns null", async () => {
    const handler = createHandler(() => null, { contract: "web" });
    const res = await handler(new Request("https://example.com/page"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });
});

describe("createHandler — adapter contract (Next-compiled proxy)", () => {
  it("invokes middleware with a mutable plain request and reads response from the result", async () => {
    // Mimic the Next-compiled proxy: it mutates request.url and rebuilds
    // headers via Object.entries(request.headers), then returns { response }.
    const middleware = vi.fn((arg: { request: any }) => {
      // Would throw if request.url were a getter-only Request property.
      arg.request.url = arg.request.url.replace(/\.rsc($|\?)/, "$1");
      const rebuilt = Object.entries(arg.request.headers);
      const lang =
        rebuilt.find(([k]) => k.toLowerCase() === "accept-language")?.[1] ?? "";
      const locale = String(lang).includes("fr") ? "fr" : "en";
      return {
        response: new Response(null, {
          status: 200,
          headers: {
            "x-middleware-rewrite": `https://example.com/${locale}/about`,
          },
        }),
        waitUntil: Promise.resolve(),
      };
    });
    const handler = createHandler(middleware, { contract: "adapter" });

    const res = await handler(
      new Request("https://example.com/about", {
        headers: { "accept-language": "fr-FR,fr;q=0.9" },
      }),
    );

    const arg = middleware.mock.calls[0][0];
    expect(arg.request).not.toBeInstanceOf(Request);
    // Headers passed as a plain object so Object.entries works.
    expect(typeof arg.request.headers).toBe("object");
    expect(arg.request.headers["accept-language"]).toBe("fr-FR,fr;q=0.9");
    expect(res.headers.get("x-amplify-middleware-req-uri")).toBe("/fr/about");
  });

  it("returns unmodifiedRequest when the proxy result has no response", async () => {
    const handler = createHandler(() => ({ waitUntil: Promise.resolve() }), {
      contract: "adapter",
    });
    const res = await handler(new Request("https://example.com/page"));
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });
});

describe("createHandler — auto contract", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("uses the web contract when middleware accepts a Request", async () => {
    const middleware = vi.fn(
      (request: Request) =>
        new Response(null, {
          status: 200,
          headers: { "x-middleware-rewrite": `${request.url}x` },
        }),
    );
    const handler = createHandler(middleware, { contract: "auto" });
    const res = await handler(new Request("https://example.com/p"));
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
  });

  it("falls back to the adapter contract when middleware reads arg.request.url", async () => {
    // Throws on a bare Request (no .request), succeeds with { request }.
    const middleware = vi.fn((arg: any) => {
      const url = arg.request.url; // throws TypeError when arg is a Request
      return {
        response: new Response(null, {
          status: 200,
          headers: { "x-middleware-rewrite": url },
        }),
      };
    });
    const handler = createHandler(middleware, { contract: "auto" });
    const res = await handler(new Request("https://example.com/p"));
    expect(middleware).toHaveBeenCalledTimes(2);
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
  });

  it("defaults to auto when no options are provided", async () => {
    const handler = createHandler(
      (_request: Request) =>
        new Response(null, {
          status: 200,
          headers: { "x-middleware-next": "1" },
        }),
    );
    const res = await handler(new Request("https://example.com/p"));
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });
});

describe("cookie propagation", () => {
  it("preserves every Set-Cookie on a redirect", async () => {
    // Copying headers with `headers.set` keeps only the last Set-Cookie, which
    // silently drops cookies on auth redirects that write both a session and a
    // cart/CSRF cookie.
    const headers = new Headers({ Location: "https://example.com/login" });
    headers.append("set-cookie", "session=abc; Path=/; HttpOnly");
    headers.append("set-cookie", "sessionCartId=cart-1; Path=/");
    const handler = createHandler(
      () => new Response(null, { status: 307, headers }),
      {
        contract: "web",
      },
    );

    const res = await handler(new Request("https://example.com/admin"));

    expect(res.status).toBe(307);
    expect(res.headers.getSetCookie()).toEqual([
      "session=abc; Path=/; HttpOnly",
      "sessionCartId=cart-1; Path=/",
    ]);
  });

  it("forwards x-middleware-set-cookie as a request header op", async () => {
    // Next stamps the updated cookie jar onto the middleware response as
    // x-middleware-set-cookie and reads it back off the *request* to populate
    // cookies() during the render. Without forwarding it, a cookie written in
    // middleware is invisible to the page it was written for.
    const headers = new Headers({ "x-middleware-next": "1" });
    headers.set("x-middleware-set-cookie", "sessionCartId=cart-1; Path=/");
    headers.append("set-cookie", "sessionCartId=cart-1; Path=/");
    const handler = createHandler(
      () => new Response(null, { status: 200, headers }),
      {
        contract: "web",
      },
    );

    const res = await handler(new Request("https://example.com/cart"));

    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(
      res.headers.get(
        "x-amplify-middleware-req-0-header-set-x-middleware-set-cookie",
      ),
    ).toBe("sessionCartId=cart-1; Path=/");
    expect(
      res.headers.get("x-amplify-middleware-res-1-header-append-Set-Cookie"),
    ).toBe("sessionCartId=cart-1; Path=/");
  });
});

describe("request header overrides", () => {
  // `NextResponse.next({ request: { headers } })` lists EVERY request header in
  // x-middleware-override-headers. Replaying all of them as appends duplicated
  // Host and Content-Length and the compute answered 400.
  function overrideResponse(entries: Record<string, string>): Response {
    const headers = new Headers({ "x-middleware-next": "1" });
    for (const [k, v] of Object.entries(entries)) {
      headers.set(`x-middleware-request-${k}`, v);
    }
    headers.set(
      "x-middleware-override-headers",
      Object.keys(entries).join(","),
    );
    return new Response(null, { status: 200, headers });
  }

  it("emits only the headers the middleware changed, as set", async () => {
    const handler = createHandler(
      () =>
        overrideResponse({
          host: "example.com",
          "content-length": "0",
          accept: "text/html",
          "x-lab": "added",
        }),
      { contract: "web" },
    );
    const res = await handler(
      new Request("https://example.com/page", {
        headers: { accept: "text/html" },
      }),
    );
    const ops = [...res.headers.keys()].filter((k) =>
      k.startsWith("x-amplify-middleware-req-"),
    );
    expect(ops).toEqual(["x-amplify-middleware-req-0-header-set-x-lab"]);
    expect(res.headers.get("x-amplify-middleware-req-0-header-set-x-lab")).toBe(
      "added",
    );
  });

  it("returns unmodifiedRequest when the override changes nothing", async () => {
    const handler = createHandler(
      () => overrideResponse({ host: "example.com", accept: "text/html" }),
      { contract: "web" },
    );
    const res = await handler(
      new Request("https://example.com/page", {
        headers: { accept: "text/html" },
      }),
    );
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });

  it("removes a header the middleware dropped from the request", async () => {
    const handler = createHandler(
      () => overrideResponse({ accept: "text/html" }),
      { contract: "web" },
    );
    const res = await handler(
      new Request("https://example.com/page", {
        headers: { accept: "text/html", "x-drop-me": "1" },
      }),
    );
    expect(
      res.headers.get("x-amplify-middleware-req-1-header-remove-x-drop-me"),
    ).toBe("");
  });

  it.each([
    {
      name: "overwrites an existing header with set, not append",
      incoming: { "x-overwrite": "from-client" },
      override: { "x-overwrite": "from-mw" },
      expected: {
        "x-amplify-middleware-req-0-header-set-x-overwrite": "from-mw",
      },
    },
    {
      name: "sets a new header",
      incoming: {},
      override: { "x-new": "v" },
      expected: { "x-amplify-middleware-req-0-header-set-x-new": "v" },
    },
    {
      name: "deletes a header with set-to-empty then remove",
      incoming: { accept: "*/*", "x-delete-me": "bye" },
      override: { accept: "*/*" },
      expected: {
        "x-amplify-middleware-req-0-header-set-x-delete-me": "",
        "x-amplify-middleware-req-1-header-remove-x-delete-me": "",
      },
    },
    {
      name: "deletes a comma-joined header the same way",
      incoming: { accept: "*/*", "x-multi": "a, b" },
      override: { accept: "*/*" },
      expected: {
        "x-amplify-middleware-req-0-header-set-x-multi": "",
        "x-amplify-middleware-req-1-header-remove-x-multi": "",
      },
    },
    {
      name: "deletes a cookie header the same way",
      incoming: { accept: "*/*", cookie: "a=1; b=2" },
      override: { accept: "*/*" },
      expected: {
        "x-amplify-middleware-req-0-header-set-cookie": "",
        "x-amplify-middleware-req-1-header-remove-cookie": "",
      },
    },
    {
      name: "drops an override of a router-owned header",
      incoming: { accept: "*/*" },
      override: { accept: "*/*", "x-amplify-foo": "1" },
      expected: {},
    },
    {
      name: "emits nothing for unchanged headers such as user-agent",
      incoming: { "user-agent": "curl/8", "x-keep": "1" },
      override: { "user-agent": "curl/8", "x-keep": "1", "x-overwrite": "n" },
      expected: { "x-amplify-middleware-req-0-header-set-x-overwrite": "n" },
    },
    {
      name: "leaves platform-owned names alone",
      incoming: {
        accept: "*/*",
        "x-amplify-foo": "1",
        "x-forwarded-for": "1",
        "content-encoding": "gzip",
        "x-deployment-id": "d",
        "x-project-id": "p",
      },
      override: { accept: "*/*" },
      expected: {},
    },
  ])("$name", async ({ incoming, override, expected }) => {
    const handler = createHandler(() => overrideResponse(override), {
      contract: "web",
    });
    const res = await handler(
      new Request("https://example.com/page", { headers: incoming }),
    );
    const ops = Object.fromEntries(
      [...res.headers.entries()].filter(([k]) =>
        k.startsWith("x-amplify-middleware-req-"),
      ),
    );
    expect(ops).toEqual(expected);
  });

  it("emits nothing for a listed header that has no value and was never sent", async () => {
    const handler = createHandler(
      () =>
        new Response(null, {
          status: 200,
          headers: {
            "x-middleware-next": "1",
            "x-middleware-override-headers": "x-ghost",
          },
        }),
      { contract: "web" },
    );
    const res = await handler(new Request("https://example.com/page"));
    const ops = [...res.headers.keys()].filter((k) =>
      k.startsWith("x-amplify-middleware-req-"),
    );
    expect(ops).toEqual([]);
  });

  it("applies the same diff on a rewrite", async () => {
    const handler = createHandler(
      () => {
        const r = overrideResponse({ host: "example.com", "x-lab": "v" });
        r.headers.delete("x-middleware-next");
        r.headers.set("x-middleware-rewrite", "https://example.com/target");
        return r;
      },
      { contract: "web" },
    );
    const res = await handler(new Request("https://example.com/page"));
    expect(res.headers.get("x-amplify-middleware-req-uri")).toBe("/target");
    expect(res.headers.get("x-amplify-middleware-req-0-header-set-x-lab")).toBe(
      "v",
    );
    expect([...res.headers.keys()].some((k) => k.endsWith("-host"))).toBe(
      false,
    );
  });
});

describe("early responses", () => {
  it("relays the body along with status and headers", async () => {
    const handler = createHandler(
      () =>
        new Response("blocked by proxy", {
          status: 401,
          headers: { "content-type": "text/plain", "x-reason": "no-session" },
        }),
      { contract: "web" },
    );
    const res = await handler(new Request("https://example.com/lab/mw/block"));
    expect(res.status).toBe(401);
    expect(res.headers.get("x-amplify-middleware-result")).toBe(
      "earlyResponse",
    );
    expect(res.headers.get("x-reason")).toBe("no-session");
    expect(await res.text()).toBe("blocked by proxy");
  });
});

describe("createHandler — wrapper-style middleware (web contract)", () => {
  /**
   * Mimics OpenNext's `edgeFunctionHandler`: accepts a `Request`, spreads it
   * into the Next-compiled entry, which then rebuilds headers with
   * `Object.entries(request.headers)`. Every request header is lost — silently,
   * with no error to trigger the auto contract's adapter fallback — unless
   * `request.headers` is enumerable.
   */
  function makeWrapperMiddleware(
    onHeaders: (rebuilt: Headers) => Response,
  ): (request: Request) => Response {
    return (request: Request) => {
      const forwarded = { ...request, page: { name: "middleware" } } as {
        url?: string;
        headers?: Record<string, string>;
      };
      const rebuilt = new Headers();
      for (const [key, value] of Object.entries(forwarded.headers ?? {})) {
        rebuilt.append(key, value);
      }
      return onHeaders(rebuilt);
    };
  }

  it("forwards request headers through a spread into the Next entry", async () => {
    let seen: Headers | undefined;
    const middleware = makeWrapperMiddleware((rebuilt) => {
      seen = rebuilt;
      return new Response(null, {
        status: 200,
        headers: { "x-middleware-next": "1" },
      });
    });
    const handler = createHandler(middleware, { contract: "auto" });

    await handler(
      new Request("https://example.com/cart", {
        headers: {
          cookie: "sessionCartId=abc123; other=xyz",
          "x-custom": "hello",
        },
      }),
    );

    expect(seen?.get("cookie")).toBe("sessionCartId=abc123; other=xyz");
    expect(seen?.get("x-custom")).toBe("hello");
  });

  it("exposes url and method across a spread", async () => {
    let forwarded: Record<string, unknown> = {};
    const handler = createHandler(
      (request: Request) => {
        forwarded = { ...request } as Record<string, unknown>;
        return new Response(null, {
          status: 200,
          headers: { "x-middleware-next": "1" },
        });
      },
      { contract: "web" },
    );

    await handler(new Request("https://example.com/p", { method: "POST" }));

    expect(forwarded.url).toBe("https://example.com/p");
    expect(forwarded.method).toBe("POST");
  });

  it("still behaves as a Headers instance for direct middleware", async () => {
    const observed: Record<string, unknown> = {};
    const handler = createHandler(
      (request: Request) => {
        observed.isRequest = request instanceof Request;
        observed.get = request.headers.get("cookie");
        observed.has = request.headers.has("x-custom");
        observed.copied = new Headers(request.headers).get("x-custom");
        observed.entries = [...request.headers.entries()].length;
        return new Response(null, {
          status: 200,
          headers: { "x-middleware-next": "1" },
        });
      },
      { contract: "web" },
    );

    await handler(
      new Request("https://example.com/p", {
        headers: { cookie: "a=1", "x-custom": "hello" },
      }),
    );

    expect(observed.isRequest).toBe(true);
    expect(observed.get).toBe("a=1");
    expect(observed.has).toBe(true);
    expect(observed.copied).toBe("hello");
    expect(observed.entries).toBe(2);
  });
});

describe("response headers set by middleware", () => {
  async function responseOps(headers: Headers): Promise<[string, string][]> {
    headers.set("x-middleware-next", "1");
    const handler = createHandler(
      () => new Response(null, { status: 200, headers }),
      { contract: "web" },
    );
    const res = await handler(new Request("https://example.com/page"));
    return [...res.headers.entries()].filter(([name]) =>
      name.startsWith("x-amplify-middleware-res-"),
    );
  }

  it("replaces the origin's value instead of adding a second one", async () => {
    // headers.set() in Next.js middleware overrides the value the page sends.
    // A bare append would leave the origin's value in place as well.
    const ops = await responseOps(new Headers({ "x-request-url": "/page" }));

    expect(ops).toEqual([
      ["x-amplify-middleware-res-0-header-set-x-request-url", "/page"],
    ]);
  });

  it("still appends each Set-Cookie so every cookie reaches the viewer", async () => {
    const headers = new Headers();
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Path=/");

    expect(await responseOps(headers)).toEqual([
      ["x-amplify-middleware-res-0-header-append-set-cookie", "a=1; Path=/"],
      ["x-amplify-middleware-res-1-header-append-set-cookie", "b=2; Path=/"],
    ]);
  });
});

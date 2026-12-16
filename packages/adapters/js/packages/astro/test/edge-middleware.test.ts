import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sequence } from "astro/middleware";
import {
  LOCALS_HEADER,
  createAstroMiddlewareFn,
  readForwardedLocals,
  resetLocalsWarningsForTests,
  setSigningKeyForTests,
} from "../src/runtime/astro-middleware";
import {
  REWRITE_METHOD_HEADER,
  createHandler,
  translateRewrite,
} from "../src/runtime/middleware-adapter";
import { middlewareRouteTable } from "../src/integration";
import { createHandler as createServerHandler } from "../src/runtime/server";
import type { APIContext, MiddlewareNext } from "astro";

/**
 * The app's middleware now runs in its own compute, ahead of routing, so its result
 * has to be expressed to the router rather than applied to a response in hand.
 *
 * Two of Astro's context APIs cannot work as written out here and are re-implemented
 * against the router; the rest of the contract is Astro's and must be preserved
 * exactly. These tests pin both halves.
 */
/** The build writes a per-deployment key into both bundles; stand in for it here. */
beforeEach(() => {
  setSigningKeyForTests("test-key");
  resetLocalsWarningsForTests();
});
afterEach(() => setSigningKeyForTests(undefined as unknown as null));

function run(
  onRequest: (
    context: APIContext,
    next: MiddlewareNext,
  ) => Promise<Response | void> | Response | void,
  url = "https://x.test/page",
  init?: RequestInit,
) {
  return createAstroMiddlewareFn(onRequest)(new Request(url, init));
}

describe("Astro middleware, run ahead of the render", () => {
  it("continues to the render when middleware calls next()", async () => {
    const response = await run((_context, next) => next());

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("continues when middleware returns nothing at all", async () => {
    // A middleware that only reads the request is valid Astro; falling through must
    // not be mistaken for an empty early response.
    const response = await run(() => undefined);

    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it("passes an early response straight through", async () => {
    const response = await run(() => new Response("BLOCKED", { status: 403 }));

    expect(response.status).toBe(403);
    expect(await response.text()).toBe("BLOCKED");
  });

  it("keeps a redirect's status and Location", async () => {
    const response = await run((context) =>
      context.redirect("/routing-target", 301),
    );

    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/routing-target");
  });

  it("turns context.rewrite() into a rewrite the router performs", async () => {
    // Astro's standalone context stubs `rewrite` to an empty 200 response, which
    // would answer the request with a blank page instead of rewriting it.
    const response = await run((context) => context.rewrite("/routing-target"));

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "/routing-target",
    );
    expect(response.headers.get("x-middleware-next")).toBeNull();
  });

  it("turns next(path) into a rewrite too", async () => {
    const response = await run((_context, next) => next("/routing-target"));

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "/routing-target",
    );
  });

  it("resolves a relative rewrite against the request, and keeps the query", async () => {
    const response = await run(
      (context) => context.rewrite("../other?keep=1"),
      "https://x.test/nested/deep/page",
    );

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "/nested/other?keep=1",
    );
  });

  it("accepts a URL or Request as the rewrite target", async () => {
    const viaUrl = await run((context) =>
      context.rewrite(new URL("https://x.test/from-url")),
    );
    const viaRequest = await run((context) =>
      context.rewrite(new Request("https://x.test/from-request")),
    );

    expect(viaUrl.headers.get("x-middleware-rewrite")).toBe("/from-url");
    expect(viaRequest.headers.get("x-middleware-rewrite")).toBe(
      "/from-request",
    );
  });

  it("carries response headers middleware set after next()", async () => {
    // `const response = await next(); response.headers.set(...)` is the documented
    // shape. The real page response does not exist yet, so the mutation is collected
    // and the router applies it to the response that eventually goes out.
    const response = await run(async (_context, next) => {
      const downstream = await next();
      downstream.headers.set("x-frame-options", "DENY");
      return downstream;
    });

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("carries cookies set through context.cookies", async () => {
    const response = await run((context, next) => {
      context.cookies.set("session", "abc", { path: "/", httpOnly: true });
      return next();
    });

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toContain("session=abc");
    expect(cookies[0]).toContain("HttpOnly");
  });

  it("carries cookies set alongside an early response", async () => {
    const response = await run((context) => {
      context.cookies.set("flash", "denied", { path: "/" });
      return new Response("nope", { status: 403 });
    });

    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()[0]).toContain("flash=denied");
  });

  it("reads the request's cookies", async () => {
    // Middleware that gates on a cookie is the common case; the incoming request
    // must be parsed, not just the outgoing one written.
    const response = await run(
      (context) =>
        context.cookies.get("token")?.value === "good"
          ? undefined
          : new Response("DENIED", { status: 401 }),
      "https://x.test/private",
      { headers: { cookie: "token=good" } },
    );

    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it("forwards locals to the render, and reads them back", async () => {
    const response = await run((context, next) => {
      (context.locals as Record<string, unknown>).user = { id: 7 };
      return next();
    });

    const overrides = response.headers.get("x-middleware-override-headers");
    expect(overrides).toBe(LOCALS_HEADER);
    const forwarded = response.headers.get(
      `x-middleware-request-${LOCALS_HEADER}`,
    );
    // Signed, so the wire form is payload.signature rather than bare JSON.
    expect(forwarded).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    // The other end of the hop: the render reads the same object back.
    const rendered = await readForwardedLocals(
      new Request("https://x.test/page", {
        headers: { [LOCALS_HEADER]: forwarded as string },
      }),
    );
    expect(rendered).toEqual({ outcome: "use", locals: { user: { id: 7 } } });
  });

  it("clears the locals header when middleware set none", async () => {
    // The name is not reserved by the platform, so a client can send one; naming it
    // with no value is a removal, so only what this compute signed reaches the render.
    const response = await run((_context, next) => next());

    expect(response.headers.get("x-middleware-override-headers")).toBe(
      LOCALS_HEADER,
    );
    expect(
      response.headers.get(`x-middleware-request-${LOCALS_HEADER}`),
    ).toBeNull();
  });

  it("overwrites a client's locals header carried by a replacement Request", async () => {
    // `context.rewrite(new Request(url, { headers: context.request.headers }))` copies
    // every incoming header, a forged locals header included.
    const response = await run(
      (context) =>
        context.rewrite(
          new Request(new URL("/target", context.url), {
            headers: Object.fromEntries(context.request.headers),
          }),
        ),
      "https://x.test/original",
      { headers: { [LOCALS_HEADER]: "forged.value" } },
    );

    expect(
      (response.headers.get("x-middleware-override-headers") ?? "").split(","),
    ).toContain(LOCALS_HEADER);
    expect(
      response.headers.get(`x-middleware-request-${LOCALS_HEADER}`),
    ).toBeNull();
  });

  it("ignores the header entirely when this deployment signs nothing", async () => {
    // Classic mode, or no middleware at all: nothing here trusts the header, so a
    // stray one from a proxy must not fail the request.
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setSigningKeyForTests(null);
    try {
      await expect(
        readForwardedLocals(
          new Request("https://x.test/page", {
            headers: { [LOCALS_HEADER]: "anything.atall" },
          }),
        ),
      ).resolves.toEqual({ outcome: "ignore" });
    } finally {
      spy.mockRestore();
    }
  });

  it("drops only the keys that cannot cross the hop, and names them", async () => {
    // All-or-nothing serialization would answer every request with a 500 for an app
    // that works in classic mode — `{ x: undefined }` alone is enough, and it is the
    // idiom Astro's own error hint recommends for removing a value.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await run((context, next) => {
        const locals = context.locals as Record<string, unknown>;
        locals.user = { id: 7 };
        locals.when = new Date(0);
        locals.removed = undefined;
        locals.render = () => "nope";
        return next();
      });

      const forwarded = response.headers.get(
        `x-middleware-request-${LOCALS_HEADER}`,
      ) as string;
      const result = await readForwardedLocals(
        new Request("https://x.test/page", {
          headers: { [LOCALS_HEADER]: forwarded },
        }),
      );

      expect(result).toEqual({ outcome: "use", locals: { user: { id: 7 } } });
      const logged = spy.mock.calls.map((call) => call.join(" ")).join();
      for (const key of ["when", "removed", "render"]) {
        expect(logged).toContain(`"${key}"`);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("drops locals too large for the header that carries them", async () => {
    // Bounded by the router's and the compute's header limits, neither of which this
    // adapter controls; dropping loudly beats being truncated by an intermediary.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await run((context, next) => {
        (context.locals as Record<string, unknown>).blob = "x".repeat(5000);
        return next();
      });

      expect(
        response.headers.get(`x-middleware-request-${LOCALS_HEADER}`),
      ).toBeNull();
      expect(spy.mock.calls.map((c) => c.join(" ")).join()).toContain(
        "over the 4096-byte limit",
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the router protocol the middleware compute speaks", () => {
  /**
   * `createHandler` is shared with the OpenNext adapter and already translates this
   * shape; these assertions pin the seam between the two so a change to either is
   * caught here rather than on a deployment.
   */
  const handle = (
    onRequest: (
      context: APIContext,
      next: MiddlewareNext,
    ) => Promise<Response | void> | Response | void,
  ) => createHandler(createAstroMiddlewareFn(onRequest));

  it("reports a plain continue as a request whose only edit clears locals", async () => {
    // Not `unmodifiedRequest`: the router applies request edits only to a modified
    // request, and the clear is what keeps a client's copy of the locals header from
    // reaching the render. The router forwards both results the same way.
    const response = await handle((_c, next) => next())(
      new Request("https://x.test/page"),
    );

    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    const requestOps = [...response.headers.keys()].filter((key) =>
      key.startsWith("x-amplify-middleware-req-"),
    );
    expect(requestOps.sort()).toEqual(
      [
        `x-amplify-middleware-req-0-header-set-${LOCALS_HEADER}`,
        `x-amplify-middleware-req-1-header-remove-${LOCALS_HEADER}`,
      ].sort(),
    );
    expect(response.headers.get("x-amplify-middleware-req-uri")).toBeNull();
  });

  it("reports a rewrite as a modified request with the new URI", async () => {
    const response = await handle((context) => context.rewrite("/target"))(
      new Request("https://x.test/page"),
    );

    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(response.headers.get("x-amplify-middleware-req-uri")).toBe(
      "/target",
    );
  });

  it("reports a rewritten method as a router directive", async () => {
    // The whole chain, which is where this went wrong: a replacement Request's verb has
    // to arrive as `x-amplify-middleware-req-method`, the one directive that makes the
    // router change the method, or the render is entered with the original one.
    const response = await handle((_c, next) =>
      next(new Request("https://x.test/api/echo", { method: "POST" })),
    )(new Request("https://x.test/page"));

    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(response.headers.get("x-amplify-middleware-req-method")).toBe(
      "POST",
    );
    expect(response.headers.get("x-amplify-middleware-req-uri")).toBe(
      "/api/echo",
    );
    // The private directive stays private: the router only knows the `x-amplify-` names.
    expect(response.headers.get(REWRITE_METHOD_HEADER)).toBeNull();
  });

  it("reports a redirect as an early response", async () => {
    const response = await handle((context) =>
      context.redirect("/target", 302),
    )(new Request("https://x.test/page"));

    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "earlyResponse",
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/target");
  });

  it("encodes forwarded locals as a request-header operation", async () => {
    const response = await handle((context, next) => {
      (context.locals as Record<string, unknown>).tenant = "acme";
      return next();
    })(new Request("https://x.test/page"));

    const op = [...response.headers.keys()].find((key) =>
      key.includes(`header-set-${LOCALS_HEADER}`),
    );
    expect(op).toBeDefined();
    const value = response.headers.get(op as string) as string;
    expect(
      await readForwardedLocals(
        new Request("https://x.test/page", {
          headers: { [LOCALS_HEADER]: value },
        }),
      ),
    ).toEqual({ outcome: "use", locals: { tenant: "acme" } });
  });

  it("keeps the body of a response middleware wrote itself", async () => {
    // `return new Response("Forbidden", { status: 403 })` is the documented way to
    // deny a request; delivering that status with an empty body tells the client
    // nothing. The router passes early-response bodies through.
    const response = await handle(
      () =>
        new Response(JSON.stringify({ error: "denied" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    )(new Request("https://x.test/api/private"));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "denied" });
  });

  it("answers 500 rather than continuing when middleware throws", async () => {
    // Middleware is the only thing standing between the client and the render now,
    // so a thrown error must not be reported as "continue".
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await handle(() => {
        throw new Error("middleware blew up");
      })(new Request("https://x.test/page"));

      expect(response.status).toBe(500);
      expect(response.headers.get("x-amplify-middleware-result")).not.toBe(
        "unmodifiedRequest",
      );
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * `Astro.locals` reaches the render as a request header, and a client can send
 * request headers. Unauthenticated, that is a privilege escalation: an attacker
 * presents the locals of their choosing to a page that trusts what middleware put
 * there — `{"user":{"admin":true}}` against a page that checks `locals.user`.
 */
describe("forged locals are never trusted", () => {
  const forge = (value: string) =>
    readForwardedLocals(
      new Request("https://x.test/private", {
        headers: { [LOCALS_HEADER]: value },
      }),
    );

  let errors: string[];
  beforeEach(() => {
    errors = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("ignores a client-supplied payload with no signature", async () => {
    await expect(
      forge(JSON.stringify({ user: { admin: true } })),
    ).resolves.toEqual({ outcome: "ignore" });
    expect(errors.join()).toContain("malformed");
  });

  it("ignores a payload signed with the wrong key, such as another build's", async () => {
    const attacker = await createAstroMiddlewareFn((context, next) => {
      (context.locals as Record<string, unknown>).user = { admin: true };
      return next();
    })(new Request("https://x.test/page"));
    const stolen = attacker.headers.get(
      `x-middleware-request-${LOCALS_HEADER}`,
    ) as string;

    // Same payload, a different deployment's key: the signature cannot verify.
    setSigningKeyForTests("a-different-build-key");
    await expect(forge(stolen)).resolves.toEqual({ outcome: "ignore" });
    expect(errors.join()).toContain("signature does not verify");
  });

  it("ignores a tampered payload under a valid signature", async () => {
    const signed = await createAstroMiddlewareFn((context, next) => {
      (context.locals as Record<string, unknown>).user = { admin: false };
      return next();
    })(new Request("https://x.test/page"));
    const value = signed.headers.get(
      `x-middleware-request-${LOCALS_HEADER}`,
    ) as string;

    const [, signature] = value.split(".");
    const swapped = `${Buffer.from(JSON.stringify({ user: { admin: true } })).toString("base64url")}.${signature}`;

    await expect(forge(swapped)).resolves.toEqual({ outcome: "ignore" });
    expect(errors.join()).toContain("signature does not verify");
  });

  it("ignores the header when the deployment signs nothing", async () => {
    // Classic mode: nothing trusts the header, so refusing would only break requests
    // that carry a stray one.
    setSigningKeyForTests(null);

    await expect(forge("whatever.sig")).resolves.toEqual({ outcome: "ignore" });
    expect(errors.join()).toContain("no middleware key");
  });

  it("does not leak the key through a signature comparison", async () => {
    // timingSafeEqual requires equal lengths; a short signature must be ignored
    // rather than throwing out of the comparison.
    await expect(forge("eyJhIjoxfQ.x")).resolves.toEqual({ outcome: "ignore" });
  });

  it("logs each problem once, since a client can send the header at will", async () => {
    await forge("no-signature");
    await forge("still-no-signature");
    expect(errors.filter((e) => e.includes("malformed"))).toHaveLength(1);
  });

  it("renders the request without locals instead of refusing it", async () => {
    // A signature from another build is routine: the router runs the ACTIVE
    // deployment's middleware but renders a skew-pinned or canary one. Answering 403
    // would fail every such request; a page already handles "no locals".
    const seen: Array<{ locals: unknown; header: string | null }> = [];
    const app = {
      match: () => ({ route: "/private" }),
      render: (request: Request, options: { locals?: unknown }) => {
        seen.push({
          locals: options.locals,
          header: request.headers.get(LOCALS_HEADER),
        });
        return Promise.resolve(new Response("OK"));
      },
    };
    const handler = createServerHandler(
      app as unknown as Parameters<typeof createServerHandler>[0],
    );
    const stolen = await createAstroMiddlewareFn((context, next) => {
      (context.locals as Record<string, unknown>).user = { admin: true };
      return next();
    })(new Request("https://x.test/page"));
    const signed = stolen.headers.get(
      `x-middleware-request-${LOCALS_HEADER}`,
    ) as string;
    setSigningKeyForTests("the-render's-own-build-key");

    const response = await handler(
      new Request("https://x.test/private", {
        headers: { [LOCALS_HEADER]: signed },
      }),
    );

    expect(response.status).toBe(200);
    expect(seen).toEqual([{ locals: undefined, header: null }]);
  });

  describe("locals a host already attached", () => {
    // An integration or host can attach locals through Astro's own symbol before the
    // handler runs; admission must never drop them, verified header or not.
    const LOCALS_SYMBOL = Symbol.for("astro.locals");

    async function renderWith(header: string): Promise<unknown> {
      let rendered: unknown;
      const handler = createServerHandler({
        match: () => ({ route: "/page" }),
        render: (_request: Request, options: { locals?: unknown }) => {
          rendered = options.locals;
          return Promise.resolve(new Response("OK"));
        },
      } as unknown as Parameters<typeof createServerHandler>[0]);
      const incoming = new Request("https://x.test/page", {
        headers: { [LOCALS_HEADER]: header },
      });
      Reflect.set(incoming, LOCALS_SYMBOL, { host: "kept", user: "host" });
      await handler(incoming);
      return rendered;
    }

    it("keeps them when the header does not verify", async () => {
      expect(await renderWith("payload.not-a-signature")).toEqual({
        host: "kept",
        user: "host",
      });
    });

    it("merges verified locals over them", async () => {
      const signed = await createAstroMiddlewareFn((context, next) => {
        (context.locals as Record<string, unknown>).user = "middleware";
        return next();
      })(new Request("https://x.test/page"));
      const value = signed.headers.get(
        `x-middleware-request-${LOCALS_HEADER}`,
      ) as string;

      expect(await renderWith(value)).toEqual({
        host: "kept",
        user: "middleware",
      });
    });
  });
});

/**
 * Astro composes an integration's middleware and the app's with `sequence()`, and a
 * chain is the common shape as soon as one integration ships middleware. The chain
 * does its own work on `next(payload)` — reaching for the render pipeline — so these
 * pin what a chain sees out here.
 */
describe("sequenced middleware", () => {
  it.each([
    ["context.routes", Symbol.for("context.routes")],
    ["astro.pipeline", Symbol.for("astro.pipeline")],
  ])(
    "offers the pipeline under %s, which one Astro version reads",
    async (_name, symbol) => {
      // Astro 6 renamed this and dropped the old name, so only ONE of them is read by any
      // given install — and the behavioural test below can only exercise whichever Astro is
      // installed here. Both are asserted directly so the version that is not installed
      // stays covered; a miss is a 500 on the whole chain, not a degraded feature.
      let pipeline: unknown;
      await createAstroMiddlewareFn((context, next) => {
        pipeline = Reflect.get(context, symbol);
        return next();
      })(new Request("https://x.test/page"));

      expect(pipeline).toMatchObject({
        // Astro reads `serverLike` on the pipeline (5) or on its manifest (6); false in
        // both keeps the ForbiddenRewrite check inert.
        serverLike: false,
        manifest: { serverLike: false },
        tryRewrite: expect.any(Function),
      });
    },
  );

  it("offers the request state Astro 7 reads instead of the pipeline", async () => {
    // Astro 7 moved the lookup again: `sequence()` reads the state's manifest and
    // resolves the rewrite through Astro's own environment, so the manifest has to be
    // one Astro's production environment can work with. Asserted directly for the same
    // reason as the pipeline symbols above.
    let state: unknown;
    await createAstroMiddlewareFn(
      (context, next) => {
        state = Reflect.get(context, Symbol.for("astro.fetchState"));
        return next();
      },
      {
        trailingSlash: "never",
        buildFormat: "file",
        routes: [
          {
            pattern: "^\\/posts\\/([^/]+?)\\/?$",
            params: ["slug"],
            route: "/posts/[slug]",
            prerendered: true,
          },
        ],
      },
    )(new Request("https://x.test/page"));

    expect(state).toMatchObject({
      manifest: {
        serverLike: false,
        trailingSlash: "never",
        buildFormat: "file",
        base: "/",
        routes: [
          {
            routeData: {
              route: "/posts/[slug]",
              params: ["slug"],
              pattern: expect.any(RegExp),
              prerender: true,
              type: "page",
            },
          },
        ],
      },
      logger: { warn: expect.any(Function) },
    });
  });

  it("gives later handlers the REWRITTEN request when an earlier one rewrites", async () => {
    // `sequence()` resolves an intra-chain rewrite through the pipeline it expects on
    // the context. Without a stand-in it throws `Cannot read properties of undefined
    // (reading 'tryRewrite')`, so the whole chain answered 500.
    const seen: string[] = [];
    const first = ((_context: APIContext, next: MiddlewareNext) =>
      next("/rewritten")) as never;
    const second = ((context: APIContext, next: MiddlewareNext) => {
      seen.push(context.url.pathname);
      return next();
    }) as never;

    const response = await run(sequence(first, second) as never);

    expect(seen).toEqual(["/rewritten"]);
    // And the router is still told to rewrite, so the render sees it too.
    expect(response.headers.get("x-middleware-rewrite")).toBe("/rewritten");
  });

  it("lets a later handler answer outright", async () => {
    const first = ((_context: APIContext, next: MiddlewareNext) =>
      next()) as never;
    const second = (() => new Response("DENIED", { status: 401 })) as never;

    const response = await run(sequence(first, second) as never);

    expect(response.status).toBe(401);
    expect(await response.text()).toBe("DENIED");
  });

  it("collects locals set by every handler in the chain", async () => {
    const first = ((context: APIContext, next: MiddlewareNext) => {
      (context.locals as Record<string, unknown>).tenant = "acme";
      return next();
    }) as never;
    const second = ((context: APIContext, next: MiddlewareNext) => {
      (context.locals as Record<string, unknown>).user = "ada";
      return next();
    }) as never;

    const response = await run(sequence(first, second) as never);
    const forwarded = response.headers.get(
      `x-middleware-request-${LOCALS_HEADER}`,
    ) as string;

    expect(
      await readForwardedLocals(
        new Request("https://x.test/page", {
          headers: { [LOCALS_HEADER]: forwarded },
        }),
      ),
    ).toEqual({ outcome: "use", locals: { tenant: "acme", user: "ada" } });
  });
});

/**
 * `Astro.currentLocale` and friends are computed from the app's own i18n config, which
 * a request cannot supply — the build bakes it in. Hard-coding empties here left
 * locale-aware middleware seeing no locale while the same code worked in classic mode.
 */
describe("i18n context", () => {
  const site = {
    locales: ["en", "fr"],
    defaultLocale: "en",
    trailingSlash: "ignore",
    buildFormat: "directory",
  };

  it("resolves the current locale from the URL", async () => {
    let locale: string | undefined;
    await createAstroMiddlewareFn((context, next) => {
      locale = context.currentLocale;
      return next();
    }, site)(new Request("https://x.test/fr/about"));

    expect(locale).toBe("fr");
  });

  it("falls back to the app's default locale", async () => {
    let locale: string | undefined;
    await createAstroMiddlewareFn((context, next) => {
      locale = context.currentLocale;
      return next();
    }, site)(new Request("https://x.test/about"));

    expect(locale).toBe("en");
  });

  it("reads the visitor's preferred locale from Accept-Language", async () => {
    let preferred: string | undefined;
    await createAstroMiddlewareFn((context, next) => {
      preferred = context.preferredLocale;
      return next();
    }, site)(
      new Request("https://x.test/about", {
        headers: { "accept-language": "fr-FR,fr;q=0.9,en;q=0.8" },
      }),
    );

    expect(preferred).toBe("fr");
  });

  it("sees no locale when the app configures no i18n", async () => {
    let locale: string | undefined;
    await createAstroMiddlewareFn((context, next) => {
      locale = context.currentLocale;
      return next();
    })(new Request("https://x.test/fr/about"));

    expect(locale).toBeUndefined();
  });
});

/**
 * A replacement `Request` is more than a URL: Astro's contract is that its headers and
 * method carry into what runs next, and middleware uses that to inject auth, locale or
 * tracing context. Reducing it to a path made those injections vanish in edge mode.
 */
describe("a rewritten Request carries its own state", () => {
  const rewriteTo = (request: Request) =>
    run((context) => context.rewrite(request), "https://x.test/original", {
      headers: { "x-keep": "kept", "x-drop": "gone" },
    });

  it("forwards headers the replacement added or changed", async () => {
    const response = await rewriteTo(
      new Request("https://x.test/target", {
        headers: { "x-keep": "kept", "x-drop": "gone", "x-auth": "injected" },
      }),
    );

    expect(response.headers.get("x-middleware-rewrite")).toBe("/target");
    expect(response.headers.get("x-middleware-override-headers")).toContain(
      "x-auth",
    );
    expect(response.headers.get("x-middleware-request-x-auth")).toBe(
      "injected",
    );
  });

  it("forwards a header the replacement dropped as a removal", async () => {
    const response = await rewriteTo(
      new Request("https://x.test/target", {
        headers: { "x-keep": "kept" },
      }),
    );

    // Named in the override list with no value header: the extractor reads that as a
    // removal.
    expect(response.headers.get("x-middleware-override-headers")).toContain(
      "x-drop",
    );
    expect(response.headers.get("x-middleware-request-x-drop")).toBeNull();
  });

  it("forwards a changed method all the way to a router directive", async () => {
    // Asserting the runner's own header was what hid the bug: the translator never read
    // it, so the render kept the original verb while this side looked correct. The
    // assertion that matters is the directive the ROUTER acts on.
    const response = await rewriteTo(
      new Request("https://x.test/target", { method: "POST" }),
    );
    expect(response.headers.get(REWRITE_METHOD_HEADER)).toBe("POST");

    const translated = translateRewrite(response);
    expect(translated.headers.get("x-amplify-middleware-req-method")).toBe(
      "POST",
    );
    expect(translated.headers.get("x-amplify-middleware-req-uri")).toBe(
      "/target",
    );
  });

  it("says nothing about the method when the rewrite kept it", async () => {
    const response = await rewriteTo(new Request("https://x.test/target"));

    expect(response.headers.get(REWRITE_METHOD_HEADER)).toBeNull();
    expect(
      translateRewrite(response).headers.get("x-amplify-middleware-req-method"),
    ).toBeNull();
  });

  it("says so when the new method cannot carry the body still being forwarded", async () => {
    // The router swaps the verb and forwards the body it already has. A POST rewritten
    // to GET therefore arrives at the render as a GET with a `content-length`, which is
    // not something classic mode can produce — so it is said out loud rather than left
    // to be discovered.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await run(
        (_context, next) =>
          next(new Request("https://x.test/target", { method: "GET" })),
        "https://x.test/submit",
        { method: "POST", body: "a=1" },
      );

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("carries no body"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("stays quiet when the rewritten method can carry a body", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await run(
        (_context, next) =>
          next(new Request("https://x.test/target", { method: "PUT" })),
        "https://x.test/submit",
        { method: "POST", body: "a=1" },
      );

      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps a request header called `method` clear of the method directive", async () => {
    // The two used to share the `x-middleware-request-` namespace, so one silently
    // overwrote the other — and a header value could have arrived as the request's
    // method, which the router answers 500 for when it cannot parse it.
    const response = await rewriteTo(
      new Request("https://x.test/target", {
        method: "PUT",
        headers: { method: "not-a-verb" },
      }),
    );

    const translated = translateRewrite(response);
    expect(translated.headers.get("x-amplify-middleware-req-method")).toBe(
      "PUT",
    );
    expect(
      translated.headers.get("x-amplify-middleware-req-0-header-set-method"),
    ).toBe("not-a-verb");
  });

  it("keeps the locals override alongside the rewrite's headers", async () => {
    // Both need `x-middleware-override-headers`, which may only be written once —
    // whichever wrote it last used to silently discard the other.
    const response = await run((context) => {
      (context.locals as Record<string, unknown>).tenant = "acme";
      return context.rewrite(
        new Request("https://x.test/target", {
          headers: { "x-auth": "injected" },
        }),
      );
    }, "https://x.test/original");

    const named = (
      response.headers.get("x-middleware-override-headers") ?? ""
    ).split(",");
    expect(named).toContain("x-auth");
    expect(named).toContain(LOCALS_HEADER);
    expect(response.headers.get(`x-middleware-request-x-auth`)).toBe(
      "injected",
    );
    expect(
      response.headers.get(`x-middleware-request-${LOCALS_HEADER}`),
    ).toBeTruthy();
  });

  it("reports a body it cannot carry rather than half-applying the rewrite", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await run(
        (context) =>
          context.rewrite(
            new Request("https://x.test/target", {
              method: "POST",
              body: "payload",
            }),
          ),
        "https://x.test/original",
      );

      expect(spy.mock.calls.map((c) => c.join(" ")).join()).toContain(
        "changed the body",
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe("cookies written after next()", () => {
  it("forwards Set-Cookie appended to the response middleware got back", async () => {
    // `const res = await next(); res.headers.append("set-cookie", …)` is the shape
    // session-refresh and CSRF middleware use; dropping it changed behaviour against
    // classic mode.
    const response = await run(async (_context, next) => {
      const downstream = await next();
      downstream.headers.append("set-cookie", "session=refreshed; Path=/");
      return downstream;
    });

    expect(response.headers.getSetCookie()).toContain(
      "session=refreshed; Path=/",
    );
  });

  it("keeps both context.cookies and response cookies", async () => {
    const response = await run(async (context, next) => {
      context.cookies.set("via-context", "1", { path: "/" });
      const downstream = await next();
      downstream.headers.append("set-cookie", "via-response=1; Path=/");
      return downstream;
    });

    const cookies = response.headers.getSetCookie().join("; ");
    expect(cookies).toContain("via-context=1");
    expect(cookies).toContain("via-response=1");
  });

  it("reaches the router as cookie operations", async () => {
    const handled = await createHandler(
      createAstroMiddlewareFn(async (_context, next) => {
        const downstream = await next();
        downstream.headers.append("set-cookie", "session=refreshed; Path=/");
        return downstream;
      }),
    )(new Request("https://x.test/page"));

    const op = [...handled.headers.entries()].find(([key]) =>
      key.includes("header-append-set-cookie"),
    );
    expect(op?.[1]).toBe("session=refreshed; Path=/");
  });
});

/**
 * Middleware that reads the request body — auth on a POST, webhook signature checks —
 * works inside the render in classic mode. Three layers used to drop it on the way to
 * the middleware compute: the manifest asked the router not to send it, the HTTP shim
 * built a body-less Request, and `createHandler` rebuilt it again without one.
 */
describe("request bodies reach middleware", () => {
  it("hands a POST body to the middleware function", async () => {
    let seen: string | undefined;
    const handled = await createHandler(
      createAstroMiddlewareFn(async (context, next) => {
        seen = await context.request.text();
        return next();
      }),
    )(
      new Request("https://x.test/api/hook", {
        method: "POST",
        body: '{"event":"ping"}',
        headers: { "content-type": "application/json" },
      }),
    );

    expect(seen).toBe('{"event":"ping"}');
    expect(handled.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(handled.headers.get("x-amplify-middleware-req-uri")).toBeNull();
  });

  it("parses it as JSON, the shape middleware actually uses", async () => {
    let parsed: unknown;
    await createHandler(
      createAstroMiddlewareFn(async (context, next) => {
        parsed = await context.request.json();
        return next();
      }),
    )(
      new Request("https://x.test/api/hook", {
        method: "POST",
        body: JSON.stringify({ token: "abc" }),
        headers: { "content-type": "application/json" },
      }),
    );

    expect(parsed).toEqual({ token: "abc" });
  });

  it("lets middleware answer on what the body said", async () => {
    const deny = createHandler(
      createAstroMiddlewareFn(async (context, next) => {
        const body = (await context.request.json()) as { token?: string };
        return body.token === "good"
          ? next()
          : new Response("DENIED", { status: 401 });
      }),
    );

    const rejected = await deny(
      new Request("https://x.test/api/hook", {
        method: "POST",
        body: JSON.stringify({ token: "bad" }),
      }),
    );
    expect(rejected.status).toBe(401);
    expect(await rejected.text()).toBe("DENIED");
  });

  it("leaves a GET alone", async () => {
    // A GET has no body; constructing a Request with one throws.
    const handled = await createHandler(
      createAstroMiddlewareFn((_context, next) => next()),
    )(new Request("https://x.test/page"));

    expect(handled.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(handled.headers.get("x-amplify-middleware-req-uri")).toBeNull();
  });
});

/**
 * `middlewareEntryPoint` is Astro's signal for "this app HAS middleware". An app
 * without any still emits a `_noop-middleware.mjs` chunk, but Astro records the entry
 * point only for the chunk whose facade is `astro-internal:middleware`, so a no-op app
 * must not gain a compute or a pre-cache hop. Pinned here because the distinction is
 * invisible from the file listing.
 */
describe("apps with no middleware", () => {
  it("is what the integration keys on, not the presence of a noop chunk", async () => {
    const source = await fs.readFile(
      new URL("../src/integration.ts", import.meta.url),
      "utf-8",
    );

    expect(source).toMatch(
      /const hasMiddleware = middlewareEntryUrl !== undefined;/,
    );
    // And the only thing that sets it is Astro's own report.
    const assignments = source.match(/middlewareEntryUrl = /g) ?? [];
    expect(assignments).toHaveLength(1);
    expect(source).toMatch(
      /middlewareEntryUrl = params\.middlewareEntryPoint as URL;/,
    );
  });
});

/**
 * The internal locals header is signed, not encrypted. Leaving it on the request would
 * hand the serialized session/user context to any page, endpoint or logger that reads
 * incoming headers — and to anything the app forwards them to.
 */
describe("the locals transport header does not survive into the render", () => {
  it("is stripped once verified, and the request is otherwise intact", async () => {
    const source = await fs.readFile(
      new URL("../src/runtime/server.ts", import.meta.url),
      "utf-8",
    );

    // Admission returns the request to use downstream, with the header removed.
    expect(source).toMatch(/headers\.delete\(LOCALS_HEADER\)/);
    expect(source).toMatch(
      /const sanitized = new Request\(request, \{ headers \}\)/,
    );
    // The shared handler renders the admitted request, not the incoming one.
    const admissions =
      source.match(/const request = await admitLocals\(incoming\)/g) ?? [];
    expect(admissions).toHaveLength(1);
  });

  it("keeps method and body when it rebuilds the request", async () => {
    // `new Request(request, { headers })` preserves everything else — a POST whose
    // body was dropped here would break every form and API call.
    const original = new Request("https://x.test/api/hook", {
      method: "POST",
      body: '{"a":1}',
      headers: {
        "content-type": "application/json",
        [LOCALS_HEADER]: "x.y",
      },
    });
    const headers = new Headers(original.headers);
    headers.delete(LOCALS_HEADER);
    const rebuilt = new Request(original, { headers });

    expect(rebuilt.method).toBe("POST");
    expect(await rebuilt.text()).toBe('{"a":1}');
    expect(rebuilt.headers.get(LOCALS_HEADER)).toBeNull();
    expect(rebuilt.headers.get("content-type")).toBe("application/json");
  });
});

describe("middleware that resolves paths against its own module URL", () => {
  it("is warned about at build time", async () => {
    const { bundleMiddleware } =
      await import("../src/adapter/compute_generator");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "astro-mw-asset-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const entry = path.join(dir, "_astro-internal_middleware.mjs");
      await fs.writeFile(
        entry,
        [
          'const url = new URL("./policy.json", import.meta.url);',
          "export const onRequest = (_c, next) => next();",
        ].join("\n"),
      );

      await bundleMiddleware(entry, path.join(dir, ".amplify"));

      expect(warn.mock.calls.map((c) => c.join(" ")).join()).toContain(
        "import.meta.url",
      );
    } finally {
      warn.mockRestore();
      await fs.remove(dir);
    }
  });

  it("says nothing for middleware that does not", async () => {
    const { bundleMiddleware } =
      await import("../src/adapter/compute_generator");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "astro-mw-plain-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const entry = path.join(dir, "_astro-internal_middleware.mjs");
      await fs.writeFile(
        entry,
        "export const onRequest = (_c, next) => next();",
      );

      await bundleMiddleware(entry, path.join(dir, ".amplify"));

      expect(warn.mock.calls.map((c) => c.join(" ")).join()).not.toContain(
        "import.meta.url",
      );
    } finally {
      warn.mockRestore();
      await fs.remove(dir);
    }
  });
});

/**
 * `context.params`, `context.routePattern` and `context.isPrerendered` all come from the
 * matched route, which a standalone context has none of — so `/posts/[slug]` saw `slug`
 * as undefined and middleware keyed off a dynamic segment behaved differently here than
 * in classic mode. The build ships the route table for exactly this.
 */
describe("route metadata in edge middleware", () => {
  const site = {
    routes: [
      {
        pattern: "^\\/posts\\/([^/]+?)\\/?$",
        params: ["slug"],
        route: "/posts/[slug]",
        prerendered: false,
      },
      {
        pattern: "^\\/docs(?:\\/(.*?))?\\/?$",
        params: ["...path"],
        route: "/docs/[...path]",
        prerendered: false,
      },
      {
        pattern: "^\\/about\\/?$",
        params: [],
        route: "/about",
        prerendered: true,
      },
    ],
  };

  it("fills params for a dynamic route", async () => {
    let seen: Record<string, string | undefined> | undefined;
    await createAstroMiddlewareFn((context, next) => {
      seen = context.params;
      return next();
    }, site)(new Request("https://x.test/posts/hello-world"));

    expect(seen).toEqual({ slug: "hello-world" });
  });

  it("fills a rest parameter", async () => {
    let seen: Record<string, string | undefined> | undefined;
    await createAstroMiddlewareFn((context, next) => {
      seen = context.params;
      return next();
    }, site)(new Request("https://x.test/docs/guides/deploy"));

    expect(seen).toEqual({ path: "guides/deploy" });
  });

  it("reports the route pattern and prerendered flag", async () => {
    let pattern: string | undefined;
    let prerendered: boolean | undefined;
    await createAstroMiddlewareFn((context, next) => {
      pattern = context.routePattern;
      prerendered = context.isPrerendered;
      return next();
    }, site)(new Request("https://x.test/about"));

    expect(pattern).toBe("/about");
    expect(prerendered).toBe(true);
  });

  it("leaves params empty for a path no route claims", async () => {
    // A miss is still handed to middleware — that is how a redirect of an unknown URL
    // works — it simply has no route to describe.
    let seen: Record<string, string | undefined> | undefined;
    await createAstroMiddlewareFn((context, next) => {
      seen = context.params;
      return next();
    }, site)(new Request("https://x.test/nothing-here"));

    expect(seen).toEqual({});
  });

  it("gives a later handler the params of the route it was rewritten INTO", async () => {
    // The half a rewrite used to lose: `sequence()` recomputes params from the target
    // route, and with no table they came out empty.
    const seen: Array<Record<string, string | undefined>> = [];
    const first = ((_context: APIContext, next: MiddlewareNext) =>
      next("/posts/rewritten")) as never;
    const second = ((context: APIContext, next: MiddlewareNext) => {
      seen.push(context.params);
      return next();
    }) as never;

    const response = await createAstroMiddlewareFn(
      sequence(first, second) as never,
      site,
    )(new Request("https://x.test/start-here"));

    expect(seen).toEqual([{ slug: "rewritten" }]);
    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "/posts/rewritten",
    );
  });

  it("still reaches the later handler when the rewrite target matches no route", async () => {
    // The router answers 404 for it afterwards; the chain must not break here.
    const seen: string[] = [];
    const first = ((_context: APIContext, next: MiddlewareNext) =>
      next("/nowhere")) as never;
    const second = ((context: APIContext, next: MiddlewareNext) => {
      seen.push(context.url.pathname);
      return next();
    }) as never;

    const response = await createAstroMiddlewareFn(
      sequence(first, second) as never,
      site,
    )(new Request("https://x.test/start-here"));

    expect(seen).toEqual(["/nowhere"]);
    expect(response.headers.get("x-middleware-rewrite")).toBe("/nowhere");
  });

  it("carries a POST body through an intra-chain rewrite", async () => {
    let body: string | undefined;
    const first = ((_context: APIContext, next: MiddlewareNext) =>
      next("/posts/target")) as never;
    const second = (async (context: APIContext, next: MiddlewareNext) => {
      body = await context.request.text();
      return next();
    }) as never;

    await createAstroMiddlewareFn(
      sequence(first, second) as never,
      site,
    )(
      new Request("https://x.test/start-here", {
        method: "POST",
        body: "payload",
      }),
    );

    expect(body).toBe("payload");
  });
});

describe("route metadata under a base path", () => {
  // The table ships base-prefixed patterns, because middleware is handed the deployed
  // path: `/docs/posts/123`, not `/posts/123`. Without that a based app matched no
  // route and params came out empty while classic mode resolved them.
  const site = {
    routes: [
      {
        pattern: "^/docs\\/posts\\/([^/]+?)\\/?$",
        params: ["slug"],
        route: "/posts/[slug]",
        prerendered: false,
      },
    ],
  };

  it("matches the deployed path and keeps Astro's own route template", async () => {
    let params: Record<string, string | undefined> | undefined;
    let pattern: string | undefined;
    await createAstroMiddlewareFn((context, next) => {
      params = context.params;
      pattern = context.routePattern;
      return next();
    }, site)(new Request("https://x.test/docs/posts/hello"));

    expect(params).toEqual({ slug: "hello" });
    // `routePattern` stays the app's own route, which is what middleware compares
    // against — the base belongs to the URL, not the route.
    expect(pattern).toBe("/posts/[slug]");
  });

  it("resolves an intra-chain rewrite against the deployed path", async () => {
    // Astro strips an app's base before matching a rewrite, which would leave nothing
    // for the base-prefixed patterns to match. The shim tells it there is no base.
    const seen: Array<Record<string, string | undefined>> = [];
    const first = ((_context: APIContext, next: MiddlewareNext) =>
      next("/docs/posts/456")) as never;
    const second = ((context: APIContext, next: MiddlewareNext) => {
      seen.push(context.params);
      return next();
    }) as never;

    await createAstroMiddlewareFn(
      sequence(first, second) as never,
      site,
    )(new Request("https://x.test/docs/elsewhere"));

    expect(seen).toEqual([{ slug: "456" }]);
  });

  it("does not match the unbased path", async () => {
    let params: Record<string, string | undefined> | undefined;
    await createAstroMiddlewareFn((context, next) => {
      params = context.params;
      return next();
    }, site)(new Request("https://x.test/posts/hello"));

    expect(params).toEqual({});
  });
});

/**
 * The table the build ships. Verbatim Astro route data goes in; what comes out has to
 * be matchable against the DEPLOYED path, which is where the base belongs.
 */
describe("the route table the build ships", () => {
  const routes = [
    {
      pattern: "/posts/[slug]",
      patternRegex: /^\/posts\/([^/]+?)\/?$/,
      params: ["slug"],
      type: "page",
      isPrerendered: false,
    },
    {
      pattern: "/feed.xml",
      patternRegex: /^\/feed\.xml\/?$/,
      params: [],
      type: "endpoint",
      isPrerendered: false,
      pathname: "/feed.xml",
    },
    {
      pattern: "/about",
      patternRegex: /^\/about\/?$/,
      params: [],
      type: "page",
      isPrerendered: true,
      pathname: "/about",
    },
    // Resolved before middleware runs, so it has no place in the table.
    {
      pattern: "/old",
      type: "redirect",
      isPrerendered: false,
      redirect: "/new",
    },
  ];

  it("carries the app's base into every pattern", () => {
    const table = middlewareRouteTable(routes, "/docs");

    for (const entry of table) {
      expect(entry.pattern.startsWith("^/docs")).toBe(true);
    }
    // And the patterns match the deployed paths, not the unbased ones.
    const post = table.find((e) => e.route === "/posts/[slug]")!;
    expect(new RegExp(post.pattern).test("/docs/posts/hello")).toBe(true);
    expect(new RegExp(post.pattern).test("/posts/hello")).toBe(false);
  });

  it("leaves patterns alone when the app has no base", () => {
    const table = middlewareRouteTable(routes, "");
    const post = table.find((e) => e.route === "/posts/[slug]")!;

    expect(new RegExp(post.pattern).test("/posts/hello")).toBe(true);
  });

  it("keeps param names, templates and the prerendered flag", () => {
    const table = middlewareRouteTable(routes, "");

    expect(table.find((e) => e.route === "/posts/[slug]")!.params).toEqual([
      "slug",
    ]);
    expect(table.find((e) => e.route === "/about")!.prerendered).toBe(true);
    expect(table.find((e) => e.route === "/feed.xml")!.prerendered).toBe(false);
  });

  it("omits redirects, which the router resolves before middleware runs", () => {
    expect(
      middlewareRouteTable(routes, "").some((e) => e.route === "/old"),
    ).toBe(false);
  });

  it("feeds params straight into the runner", async () => {
    // The two halves together: table from the build, params in the context.
    let params: Record<string, string | undefined> | undefined;
    await createAstroMiddlewareFn(
      (context, next) => {
        params = context.params;
        return next();
      },
      { routes: middlewareRouteTable(routes, "/docs") },
    )(new Request("https://x.test/docs/posts/from-the-table"));

    expect(params).toEqual({ slug: "from-the-table" });
  });
});

/**
 * The homepage of a based app, whose URL is the bare base.
 *
 * Read from Astro's own pattern builder rather than a hand-written regex: the whole
 * failure was in translating what Astro emits for `/`, so a test that supplies its own
 * shape would pass over the bug. Astro produces `^\/$` — prefixing that with the base
 * gives `^/docs\/$`, which no longer matches `/docs`, the URL the manifest routes to
 * that page and the one every link points at.
 */
describe("the index route of a based app", () => {
  /**
   * `astro/dist/core/routing/manifest/pattern.js` is not in Astro's exports map, so it
   * cannot be imported by specifier. A file URL sidesteps the map — deliberately
   * reaching at Astro's internals to keep this honest, the same way the image-service
   * test reads Astro's resolution lists.
   */
  async function astroGetPattern(): Promise<
    (
      segments: unknown[],
      base: string,
      trailingSlash: "ignore" | "always" | "never",
    ) => RegExp
  > {
    // Astro 6 moved this file up one directory; both layouts are in support range.
    const layouts = [
      ["core", "routing", "pattern.js"],
      ["core", "routing", "manifest", "pattern.js"],
    ];
    let dir = path.resolve(__dirname);
    for (;;) {
      for (const layout of layouts) {
        const candidate = path.join(
          dir,
          "node_modules",
          "astro",
          "dist",
          ...layout,
        );
        if (fs.existsSync(candidate)) {
          return (await import(pathToFileURL(candidate).href)).getPattern;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        throw new Error(
          "Astro's pattern builder was not found at any known path. If Astro moved " +
            "it again, update this test AND basedIndexPattern together.",
        );
      }
      dir = parent;
    }
  }

  /** The index page as `astro:routes:resolved` describes it: no segments, no params. */
  async function indexTable(trailingSlash: "ignore" | "always" | "never") {
    const getPattern = await astroGetPattern();
    return middlewareRouteTable(
      [
        {
          type: "page",
          route: "/",
          pattern: getPattern([], "/docs", trailingSlash),
          params: [],
          isPrerendered: true,
        },
      ],
      "/docs",
    );
  }

  it.each(["ignore", "always", "never"] as const)(
    "matches both /docs and /docs/ with trailingSlash: %s",
    async (trailingSlash) => {
      // Whatever the app's trailing-slash policy, middleware runs BEFORE the router's
      // slash redirect, so it is handed the spelling the client sent.
      const [index] = await indexTable(trailingSlash);

      expect(new RegExp(index.pattern).test("/docs")).toBe(true);
      expect(new RegExp(index.pattern).test("/docs/")).toBe(true);
      // Still the app's own paths only.
      expect(new RegExp(index.pattern).test("/")).toBe(false);
      expect(new RegExp(index.pattern).test("/docs/about")).toBe(false);
    },
  );

  it("gives the homepage its route metadata at the bare base", async () => {
    const routes = await indexTable("ignore");
    let pattern: string | undefined;
    let prerendered: boolean | undefined;
    await createAstroMiddlewareFn(
      (context, next) => {
        pattern = context.routePattern;
        prerendered = context.isPrerendered;
        return next();
      },
      { routes },
    )(new Request("https://x.test/docs"));

    expect(pattern).toBe("/");
    expect(prerendered).toBe(true);
  });

  it("keeps the unbased index matching just /", async () => {
    const getPattern = await astroGetPattern();
    const [index] = middlewareRouteTable(
      [
        {
          type: "page",
          route: "/",
          pattern: getPattern([], "/", "ignore"),
          params: [],
          isPrerendered: true,
        },
      ],
      "",
    );

    expect(new RegExp(index.pattern).test("/")).toBe(true);
    expect(new RegExp(index.pattern).test("/about")).toBe(false);
  });
});

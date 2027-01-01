import { EventEmitter } from "events";
import * as fs from "fs";
import type * as http from "http";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import {
  AMBIGUOUS_HANDLER_WARNING,
  emitSsrRuntime,
  fetchServerWrapper,
  injectIntoHtmlStream,
  pickFetchHandler,
  requestScheme,
  toFetchRequest,
} from "../src/fetch-handler.js";

describe("pickFetchHandler", () => {
  const response = new Response("ok");

  it("takes a default function export", () => {
    const handler = () => response;
    expect(pickFetchHandler({ default: handler })).toBe(handler);
  });

  it("binds a default object's fetch method", async () => {
    const module = {
      default: {
        label: "app",
        fetch(this: { label: string }) {
          return new Response(this.label);
        },
      },
    };
    const handler = pickFetchHandler(module)!;
    expect(await (await handler(new Request("http://x/"))).text()).toBe("app");
  });

  it("takes a named fetch export", () => {
    const handler = () => response;
    expect(pickFetchHandler({ fetch: handler })).toBe(handler);
  });

  it("unwraps CommonJS named-exports interop: default beside named exports", async () => {
    // `export default { fetch }` plus a named export, built as CJS: the ESM
    // namespace's default is the CJS exports object itself.
    const module = {
      default: {
        default: {
          label: "cjs",
          fetch(this: { label: string }) {
            return new Response(this.label);
          },
        },
        appName: "store",
      },
    };
    const handler = pickFetchHandler(module)!;
    expect(await (await handler(new Request("http://x/"))).text()).toBe("cjs");
  });

  it("unwraps CommonJS output.exports 'named' with a sole default", () => {
    const inner = () => response;
    expect(pickFetchHandler({ default: { default: inner } })).toBe(inner);
  });

  it("prefers a real fetch method over a non-handler default key", () => {
    const fetch = () => response;
    const handler = pickFetchHandler({ default: { fetch, default: "x" } })!;
    expect(handler(new Request("http://x/"))).toBe(response);
  });

  it("the default export wins over a named fetch, with a warning, in both formats", async () => {
    // ESM: export default { fetch } plus export function fetch().
    const esmWarnings: string[] = [];
    const esm = pickFetchHandler(
      {
        default: { fetch: () => new Response("default") },
        fetch: () => new Response("named"),
      },
      (message) => esmWarnings.push(message),
    )!;
    expect(await (await esm(new Request("http://x/"))).text()).toBe("default");
    expect(esmWarnings).toEqual([AMBIGUOUS_HANDLER_WARNING]);

    // The same module as CommonJS through ESM interop: the namespace default
    // is the exports object carrying both.
    const cjsWarnings: string[] = [];
    const cjs = pickFetchHandler(
      {
        default: {
          default: { fetch: () => new Response("default") },
          fetch: () => new Response("named"),
        },
      },
      (message) => cjsWarnings.push(message),
    )!;
    expect(await (await cjs(new Request("http://x/"))).text()).toBe("default");
    expect(cjsWarnings).toEqual([AMBIGUOUS_HANDLER_WARNING]);
  });

  it("does not warn when only one shape exists", () => {
    const warnings: string[] = [];
    pickFetchHandler({ default: { fetch: () => response } }, (message) =>
      warnings.push(message),
    );
    pickFetchHandler(
      { default: { default: { fetch: () => response }, appName: "x" } },
      (message) => warnings.push(message),
    );
    expect(warnings).toEqual([]);
  });

  it("returns null when nothing is a handler", () => {
    expect(pickFetchHandler({})).toBeNull();
    expect(pickFetchHandler({ default: { appName: "x" } })).toBeNull();
    expect(pickFetchHandler({ default: { default: { appName: "x" } } })).toBe(
      null,
    );
  });
});

function fakeRequest(
  headers: Record<string, string>,
  encrypted?: boolean,
): Parameters<typeof requestScheme>[0] {
  return { headers, socket: encrypted === undefined ? {} : { encrypted } };
}

describe("requestScheme", () => {
  it("takes the forwarded header's first value, validated", () => {
    expect(requestScheme(fakeRequest({ "x-forwarded-proto": "https" }))).toBe(
      "https",
    );
    expect(
      requestScheme(fakeRequest({ "x-forwarded-proto": "https, http" })),
    ).toBe("https");
    expect(
      requestScheme(fakeRequest({ "cloudfront-forwarded-proto": "https" })),
    ).toBe("https");
    expect(requestScheme(fakeRequest({ "x-forwarded-proto": "evil" }))).toBe(
      "http",
    );
  });

  it("falls back to the TLS state of the connection itself", () => {
    expect(requestScheme(fakeRequest({}, true))).toBe("https");
    expect(requestScheme(fakeRequest({}, false))).toBe("http");
    expect(requestScheme(fakeRequest({}))).toBe("http");
    // An invalid header does not force http on a TLS connection.
    expect(
      requestScheme(fakeRequest({ "x-forwarded-proto": "evil" }, true)),
    ).toBe("https");
  });

  it("lets a valid header beat the connection", () => {
    expect(
      requestScheme(fakeRequest({ "x-forwarded-proto": "http" }, true)),
    ).toBe("http");
  });
});

describe("toFetchRequest abort wiring", () => {
  function nodePair(method = "GET") {
    const req = Object.assign(new EventEmitter(), {
      headers: { host: "localhost" },
      rawHeaders: ["Host", "localhost"],
      method,
      url: "/work",
      socket: {},
    }) as unknown as http.IncomingMessage;
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
    }) as unknown as http.ServerResponse;
    return { req, res };
  }

  it("aborts the request when the response closes before it ended", () => {
    const { req, res } = nodePair();
    const request = toFetchRequest(req, res);
    expect(request.signal.aborted).toBe(false);
    res.emit("close");
    expect(request.signal.aborted).toBe(true);
  });

  it("does not abort after a normally finished response", () => {
    const { req, res } = nodePair();
    const request = toFetchRequest(req, res);
    (res as unknown as { writableEnded: boolean }).writableEnded = true;
    res.emit("close");
    expect(request.signal.aborted).toBe(false);
  });
});

describe("fetchServerWrapper", () => {
  it("percent-encodes the entry import so # and % name the file byte-for-byte", () => {
    const source = fetchServerWrapper("views/store#price %sheet.mjs");
    expect(source).toContain('"./views/store%23price%20%25sheet.mjs"');
    expect(source).not.toContain('"./views/store#price %sheet.mjs"');
  });

  it("percent-encodes the API import while keeping relative segments", () => {
    const source = fetchServerWrapper("handler.mjs", {
      entrypoint: "../../api cart#v2.mjs",
      prefixes: ["/api"],
    });
    expect(source).toContain('"../../api%20cart%23v2.mjs"');
  });

  it("is wiring only: the behavior lives in the copied runtime module", () => {
    const plain = fetchServerWrapper("handler.mjs");
    expect(plain).toContain('from "./__amplify-runtime.mjs"');
    expect(plain).toContain("await startServer(entry)");

    const multiplexed = fetchServerWrapper("handler.mjs", {
      entrypoint: "../api.mjs",
      prefixes: ["/api"],
      workingDirectory: "../..",
    });
    expect(multiplexed).toContain('from "./__amplify-runtime.mjs"');
    // The literal dynamic import packages the API graph. The runtime runs the
    // API in its own child process instead of calling it.
    expect(multiplexed).toContain('() => import("../api.mjs")');
    expect(multiplexed).toContain('entrypoint: "../api.mjs"');
    expect(multiplexed).toContain('prefixes: ["/api"]');
    // The API child starts in the directory where its own build ran.
    expect(multiplexed).toContain('workingDirectory: "../.."');
  });
});

describe("emitSsrRuntime", () => {
  it("writes a self-contained ESM runtime beside the entry", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amplify-runtime-"));
    try {
      emitSsrRuntime(dir);
      const source = fs.readFileSync(
        path.join(dir, "__amplify-runtime.mjs"),
        "utf8",
      );
      // Node built-ins only: after the copy there is no package to resolve.
      const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map(
        (match) => match[1],
      );
      expect(imports.length).toBeGreaterThan(0);
      for (const specifier of imports) {
        expect(specifier.startsWith("node:")).toBe(true);
      }
      expect(source).toContain("startServer");
      // No TypeScript syntax survives type stripping.
      expect(source).not.toMatch(/\binterface\s+\w+\s*\{/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("injectIntoHtmlStream", () => {
  const parts = (
    overrides: Partial<import("../src/fetch-handler.js").HtmlInjection>,
  ): import("../src/fetch-handler.js").HtmlInjection => ({
    headPrepend: "",
    head: "",
    bodyPrepend: "",
    body: "",
    ...overrides,
  });

  async function drain(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  function streamOf(...parts: (string | Buffer)[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        for (const part of parts) {
          controller.enqueue(
            typeof part === "string" ? Buffer.from(part) : part,
          );
        }
        controller.close();
      },
    });
  }

  it("injects each part at its own marker, across chunk boundaries and casing", async () => {
    const out = await drain(
      injectIntoHtmlStream(
        streamOf("<html><HEA", "D></He", "ad><body>x</bo", "dy></html>"),
        parts({ head: "<script>vite</script>", body: "<script>late</script>" }),
      ),
    );
    expect(out.toString()).toBe(
      "<html><HEAD><script>vite</script></Head><body>x<script>late</script></body></html>",
    );
  });

  it("keeps both parts in order before </body> when the document has no head", async () => {
    const headless = await drain(
      injectIntoHtmlStream(
        streamOf("<p>a</p></body>"),
        parts({ head: "<h/>", body: "<b/>" }),
      ),
    );
    expect(headless.toString()).toBe("<p>a</p><h/><b/></body>");
  });

  it("appends pending parts at the end of a marker-less stream", async () => {
    const bare = await drain(
      injectIntoHtmlStream(
        streamOf("chunk"),
        parts({ head: "<h/>", body: "<b/>" }),
      ),
    );
    expect(bare.toString()).toBe("chunk<h/><b/>");
    const headOnly = await drain(
      injectIntoHtmlStream(
        streamOf("<head></head>after"),
        parts({ head: "<h/>", body: "<b/>" }),
      ),
    );
    expect(headOnly.toString()).toBe("<head><h/></head>after<b/>");
  });

  it("flushes a streamed shell before the body completes", async () => {
    let release: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(Buffer.from("<html><head></head><body>shell"));
        await gate;
        controller.enqueue(Buffer.from(" rest</body></html>"));
        controller.close();
      },
    });
    const reader = injectIntoHtmlStream(
      body,
      parts({ head: "<s/>", body: "<t/>" }),
    ).getReader();
    // The shell (with the injection) arrives while the producer still waits.
    let shell = "";
    while (!shell.includes("shell")) {
      const { value } = await reader.read();
      shell += Buffer.from(value!).toString();
    }
    expect(shell).toContain("<head><s/></head>");
    release!();
    let rest = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += Buffer.from(value!).toString();
    }
    expect(shell + rest).toBe(
      "<html><head><s/></head><body>shell rest<t/></body></html>",
    );
  });

  it("lands each of the four parts at its own insertion point", async () => {
    const out = await drain(
      injectIntoHtmlStream(
        streamOf(
          '<html><head data-x="1">',
          "<title>t</title></head><BODY class='p'>",
          "<main>m</main></body></html>",
        ),
        parts({
          headPrepend: "<hp/>",
          head: "<ha/>",
          bodyPrepend: "<bp/>",
          body: "<ba/>",
        }),
      ),
    );
    expect(out.toString()).toBe(
      "<html><head data-x=\"1\"><hp/><title>t</title><ha/></head><BODY class='p'><bp/><main>m</main><ba/></body></html>",
    );
  });

  it("never mistakes <header> or <bodyguard> for the open tags", async () => {
    const out = await drain(
      injectIntoHtmlStream(
        streamOf("<header>x</header><bodyguard/><body>y</body>"),
        parts({ headPrepend: "<hp/>", bodyPrepend: "<bp/>" }),
      ),
    );
    // With no real <head>, the head prepend flushes at the next marker that
    // appears, before the body open tag. The body prepend lands right after
    // that tag.
    expect(out.toString()).toBe(
      "<header>x</header><bodyguard/><hp/><body><bp/>y</body>",
    );
  });

  it("completes an open tag split across chunks before injecting", async () => {
    const out = await drain(
      injectIntoHtmlStream(
        streamOf("<hea", 'd lang="e', 'n">x</head>'),
        parts({ headPrepend: "<hp/>" }),
      ),
    );
    expect(out.toString()).toBe('<head lang="en"><hp/>x</head>');
  });

  it("passes non-UTF-8 bytes through untouched", async () => {
    // "café" in Windows-1252: é is the single byte 0xE9, invalid as UTF-8.
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
    const out = await drain(
      injectIntoHtmlStream(
        streamOf(Buffer.concat([Buffer.from("<head></head><body>"), latin])),
        parts({ head: "<s/>" }),
      ),
    );
    expect(out.subarray(out.length - 4)).toEqual(latin);
    expect(out.toString("latin1")).toContain("<head><s/></head>");
  });

  it("propagates cancellation to the handler's stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("<html><head></head><body>"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const wrapped = injectIntoHtmlStream(body, parts({ head: "<s/>" }));
    const reader = wrapped.getReader();
    await reader.read();
    await reader.cancel();
    // Cancellation crosses the transform asynchronously.
    const deadline = Date.now() + 2_000;
    while (!cancelled && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(cancelled).toBe(true);
  });
});

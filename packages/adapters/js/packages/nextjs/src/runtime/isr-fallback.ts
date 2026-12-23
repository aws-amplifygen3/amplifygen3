/**
 * ISR render-failure fallback (issue #153). When a GET or HEAD for a
 * prerendered App Router page answers 5xx before any byte is sent, the
 * request is discarded and run again (at most three times) with a fallback
 * flag in an AsyncLocalStorage; under it the cache handler serves the
 * build-time page or this instance's last good render. Successful renders are
 * untouched. Prepended to `server.cjs`, it patches `http.createServer` for the
 * one server Next's `startServer` creates. Any failure in here degrades to the
 * original response, or to a plain 500 once that body is discarded.
 */

/** Response header naming the source of a fallback response, the only place
 * the name is written: the installer passes it to the wrapper, which hands it
 * to amplify-cache-handler.cjs. It must not start with `x-amplify-`: the
 * hosting platform reserves that prefix and removes such headers from
 * responses before they reach the viewer. */
export const ISR_FALLBACK_HEADER = "amplify-isr-fallback";

/** globalThis key under which the wrapper publishes the header name. */
export const ISR_FALLBACK_HEADER_KEY = "__amplifyIsrFallbackHeader";

/** globalThis keys shared with amplify-cache-handler.cjs. */
export const ISR_FALLBACK_STORAGE_KEY = "__amplifyIsrFallbackStorage";
export const ISR_FALLBACK_GLOBAL = "__amplifyIsrFallback";

/** Next's per-request metadata symbol (next/dist/server/request-meta). */
export const NEXT_REQUEST_META_KEY = "NextInternalRequestMeta";

interface RouteDefinition {
  kind?: string;
  pathname?: string;
}

/**
 * The concrete page path of a matched route: the route's pathname with its
 * dynamic segments filled from the request params (`/blog/[slug]` with
 * `{ slug: "a" }` is `/blog/a`), or undefined when a param is missing. This is
 * the key Next uses for the page in prerender-manifest.json `routes`.
 */
export function concretePathFromMatch(
  definition: RouteDefinition | undefined,
  params: Record<string, unknown> | undefined,
): string | undefined {
  if (!definition || typeof definition.pathname !== "string") {
    return undefined;
  }
  const values = params || {};
  let missing = false;
  const segments = definition.pathname.split("/").map(function (segment) {
    const optionalCatchAll = /^\[\[\.\.\.([^\]]+)\]\]$/.exec(segment);
    const catchAll = /^\[\.\.\.([^\]]+)\]$/.exec(segment);
    const single = /^\[([^\]]+)\]$/.exec(segment);
    const name = optionalCatchAll
      ? optionalCatchAll[1]
      : catchAll
        ? catchAll[1]
        : single
          ? single[1]
          : undefined;
    if (name === undefined) {
      return segment;
    }
    const value = values[name];
    if (Array.isArray(value)) {
      if (value.length === 0 && !optionalCatchAll) missing = true;
      return value.map(String).join("/");
    }
    if (value === undefined || value === null || value === "") {
      if (!optionalCatchAll) missing = true;
      return "";
    }
    return String(value);
  });
  if (missing) {
    return undefined;
  }
  const joined = segments.filter((segment) => segment !== "").join("/");
  return "/" + joined;
}

interface FallbackGlobal {
  canFallback?: (kind: string | undefined, pathname: string) => boolean;
  markFailed?: (kind: string | undefined, pathname: string) => void;
}

/**
 * Patches `http.createServer` once so the request listener of the next server
 * created is wrapped, and returns whether the patch was installed. Takes its
 * dependencies as arguments so tests can drive it with fakes; the injected
 * IIFE passes the real `http`, `AsyncLocalStorage` and `globalThis`.
 */
export function installIsrFallback(
  http: any,
  AsyncLocalStorageCtor: any,
  globalObject: any,
  concretePath: (
    definition: RouteDefinition | undefined,
    params: Record<string, unknown> | undefined,
  ) => string | undefined,
  fallbackHeader: string,
): boolean {
  if (globalObject.__amplifyIsrFallbackInstalled) {
    return false;
  }
  globalObject.__amplifyIsrFallbackInstalled = true;
  // The cache handler stamps fallback entries with this header.
  globalObject.__amplifyIsrFallbackHeader = fallbackHeader;

  const STORAGE_KEY = "__amplifyIsrFallbackStorage";
  const FALLBACK_GLOBAL = "__amplifyIsrFallback";
  const REQUEST_META = Symbol.for("NextInternalRequestMeta");
  const MAX_RETRIES = 3;
  // Kept equal to FALLBACK_MAX_REVALIDATE_SECONDS in amplify-cache-handler.cjs.
  const MAX_FALLBACK_SECONDS = 30;
  const FALLBACK_HEADER = String(fallbackHeader).toLowerCase();

  if (!globalObject[STORAGE_KEY]) {
    globalObject[STORAGE_KEY] = new AsyncLocalStorageCtor();
  }
  const storage = globalObject[STORAGE_KEY];

  // Draft mode and on-demand revalidation never read the cache, so a fallback
  // could not be served, and a failure window opened for them would hand the
  // fallback to public requests whose own render works.
  function bypassesCache(req: any): boolean {
    const headers = (req && req.headers) || {};
    if (headers["x-prerender-revalidate"] !== undefined) return true;
    const cookie = headers.cookie;
    const cookies = Array.isArray(cookie)
      ? cookie.join(";")
      : String(cookie || "");
    return /(^|;)\s*__prerender_bypass=/.test(cookies);
  }

  function fallbackPath(req: any): string | undefined {
    if (bypassesCache(req)) return undefined;
    const meta = req && req[REQUEST_META];
    const match = meta && meta.match;
    const definition = match && match.definition;
    if (!definition) return undefined;
    const concrete = concretePath(definition, meta.params || match.params);
    if (concrete === undefined) return undefined;
    const api: FallbackGlobal | undefined = globalObject[FALLBACK_GLOBAL];
    if (!api || typeof api.canFallback !== "function") return undefined;
    if (!api.canFallback(definition.kind, concrete)) return undefined;
    // Open the cache handler's fallback window for the page, so a retry that
    // joins another request's render of it still gets the fallback.
    if (typeof api.markFailed === "function") {
      api.markFailed(definition.kind, concrete);
    }
    return concrete;
  }

  function capSMaxAge(value: unknown): unknown {
    if (typeof value !== "string") return value;
    return value.replace(
      /(^|,)(\s*)s-maxage\s*=\s*(\d+)/i,
      function (_match: string, lead: string, space: string, seconds: string) {
        const capped = Math.min(Number(seconds), MAX_FALLBACK_SECONDS);
        return lead + space + "s-maxage=" + capped;
      },
    );
  }

  function headerKey(headers: any, name: string): string | undefined {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === name) return key;
    }
    return undefined;
  }

  // Applies the cap when the response is a fallback, whether Next.js set its
  // headers with setHeader or passes them to writeHead as an object.
  // The headers argument of writeHead(status[, message][, headers]): an
  // object, a flat [name, value, ...] array or an array of [name, value].
  function inlineHeaders(args: IArguments): any {
    for (let i = 1; i < args.length && i <= 2; i++) {
      if (args[i] && typeof args[i] === "object") return args[i];
    }
    return undefined;
  }

  function capFallbackCacheControl(res: any, args: IArguments) {
    const inline = inlineHeaders(args);
    const nested = Array.isArray(inline) && Array.isArray(inline[0]);
    const flat = Array.isArray(inline) && !nested;
    let inlineFallback = false;
    if (nested) {
      inlineFallback = inline.some(
        (pair: any) => String(pair[0]).toLowerCase() === FALLBACK_HEADER,
      );
    } else if (flat) {
      for (let i = 0; i < inline.length; i += 2) {
        if (String(inline[i]).toLowerCase() === FALLBACK_HEADER) {
          inlineFallback = true;
        }
      }
    } else if (inline) {
      inlineFallback = headerKey(inline, FALLBACK_HEADER) !== undefined;
    }
    if (res.getHeader(FALLBACK_HEADER) === undefined && !inlineFallback) {
      return;
    }
    if (res.getHeader("cache-control") !== undefined) {
      res.setHeader(
        "cache-control",
        capSMaxAge(res.getHeader("cache-control")),
      );
    }
    if (nested) {
      for (const pair of inline) {
        if (String(pair[0]).toLowerCase() === "cache-control") {
          pair[1] = capSMaxAge(pair[1]);
        }
      }
    } else if (flat) {
      for (let i = 0; i < inline.length; i += 2) {
        if (String(inline[i]).toLowerCase() === "cache-control") {
          inline[i + 1] = capSMaxAge(inline[i + 1]);
        }
      }
    } else if (inline) {
      const key = headerKey(inline, "cache-control");
      if (key) inline[key] = capSMaxAge(inline[key]);
    }
  }

  function lastCallback(args: IArguments): (() => void) | undefined {
    const last = args[args.length - 1];
    return typeof last === "function" ? last : undefined;
  }

  function wrapListener(listener: (req: any, res: any) => unknown) {
    return function wrappedListener(this: unknown, req: any, res: any) {
      const self = this;
      if (req.method !== "GET" && req.method !== "HEAD") {
        return listener.call(self, req, res);
      }
      const snapshot = {
        url: req.url,
        headers: Object.assign({}, req.headers),
        sendDate: res.sendDate,
      };

      // Cap the edge lifetime of a fallback response. The cache handler
      // returns a clamped lifetime, but Next.js 16.2 and 16.3 build the
      // Cache-Control header from the prerender manifest instead, so the cap
      // is applied here on every version. Every later writeHead, including the
      // implicit one from write/end, goes through this.
      const baseWriteHead = res.writeHead;
      res.writeHead = function (this: any) {
        try {
          capFallbackCacheControl(this, arguments);
        } catch {
          // Leave the header as Next.js set it.
        }
        return baseWriteHead.apply(this, arguments as any);
      };

      const originals = {
        writeHead: res.writeHead,
        write: res.write,
        end: res.end,
        flushHeaders: res.flushHeaders,
      };

      function restore() {
        res.writeHead = originals.writeHead;
        res.write = originals.write;
        res.end = originals.end;
        res.flushHeaders = originals.flushHeaders;
      }

      function fail() {
        try {
          restore();
          if (!res.headersSent && !res.destroyed) {
            for (const name of res.getHeaderNames()) res.removeHeader(name);
            res.statusCode = 500;
          }
          res.end();
        } catch {
          try {
            res.destroy();
          } catch {
            // Nothing left to do for this response.
          }
        }
      }

      // Runs the listener once and intercepts its response. While retries are
      // left, a 5xx for a page with a fallback is discarded and the request
      // runs again under the fallback flag. More than one retry is allowed
      // because Next coalesces concurrent renders of a key: a retry can join
      // another request's render that is failing, rather than the fallback.
      function attempt(fallback: boolean, retriesLeft: number): unknown {
        let state = retriesLeft > 0 ? "pending" : "pass";
        const store: { fallback: boolean; fallbackMissed?: boolean } = {
          fallback: fallback,
        };

        function decide(status: number): string {
          if (state === "pending") {
            let swallow = false;
            // The cache handler looked for a fallback in this attempt and had
            // none, so another run would only render and fail again.
            if (
              status >= 500 &&
              !store.fallbackMissed &&
              !res.headersSent &&
              !res.destroyed
            ) {
              try {
                swallow = fallbackPath(req) !== undefined;
              } catch {
                swallow = false;
              }
            }
            state = swallow ? "swallow" : "pass";
            if (!swallow) restore();
          }
          return state;
        }

        function retry() {
          try {
            if (res.destroyed || req.destroyed) {
              fail();
              return;
            }
            req.url = snapshot.url;
            for (const name of Object.keys(req.headers)) {
              if (!(name in snapshot.headers)) delete req.headers[name];
            }
            Object.assign(req.headers, snapshot.headers);
            delete req[REQUEST_META];
            for (const name of res.getHeaderNames()) res.removeHeader(name);
            // removeHeader of date, content-length or transfer-encoding also
            // turns off Node's own handling of them; turn it back on.
            res.sendDate = snapshot.sendDate;
            if (res._removedContLen === true) res._removedContLen = false;
            if (res._removedTE === true) res._removedTE = false;
            res.statusCode = 200;
            res.statusMessage = undefined;
            const result: any = attempt(true, retriesLeft - 1);
            if (result && typeof result.then === "function") {
              result.then(undefined, function () {
                if (!res.writableEnded) fail();
              });
            }
          } catch {
            fail();
          }
        }

        if (state === "pending") {
          res.writeHead = function (this: any, status: number) {
            const code = typeof status === "number" ? status : res.statusCode;
            if (decide(code) === "pass") {
              return originals.writeHead.apply(this, arguments as any);
            }
            return this;
          };
          res.flushHeaders = function (this: any) {
            if (decide(res.statusCode) === "pass") {
              return originals.flushHeaders.apply(this, arguments as any);
            }
          };
          res.write = function (this: any) {
            if (decide(res.statusCode) === "pass") {
              return originals.write.apply(this, arguments as any);
            }
            const callback = lastCallback(arguments);
            if (callback) process.nextTick(callback);
            return true;
          };
          res.end = function (this: any) {
            if (decide(res.statusCode) === "pass") {
              return originals.end.apply(this, arguments as any);
            }
            restore();
            const callback = lastCallback(arguments);
            if (callback) process.nextTick(callback);
            setImmediate(retry);
            return this;
          };
        }

        return storage.run(store, function () {
          return listener.call(self, req, res);
        });
      }

      return attempt(false, MAX_RETRIES);
    };
  }

  const originalCreateServer = http.createServer;
  http.createServer = function patchedCreateServer(this: unknown) {
    http.createServer = originalCreateServer;
    const args = Array.prototype.slice.call(arguments);
    for (let i = 0; i < args.length; i++) {
      if (typeof args[i] === "function") {
        args[i] = wrapListener(args[i]);
        break;
      }
    }
    return originalCreateServer.apply(this, args);
  };
  return true;
}

/**
 * Builds the JS source prepended to `server.cjs` to install the wrapper. It
 * must run before `startServer(...)`, so it goes at the top of the file. An
 * install failure is logged and leaves the server unwrapped.
 */
export function buildIsrFallbackInstaller(): string {
  const installSource = installIsrFallback.toString();
  const concreteSource = concretePathFromMatch.toString();
  return `;(function () {
  try {
    var installIsrFallback = (${installSource});
    var concretePathFromMatch = (${concreteSource});
    installIsrFallback(
      require("http"),
      require("async_hooks").AsyncLocalStorage,
      globalThis,
      concretePathFromMatch,
      ${JSON.stringify(ISR_FALLBACK_HEADER)}
    );
  } catch (err) {
    console.warn("[amplify-isr-fallback] install failed:", err && err.message);
  }
})();
`;
}

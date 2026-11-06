/**
 * Pages Router cache-purge-tag stamper for the Amplify OpenNext adapter.
 *
 * App Router responses carry `x-amplify-cache-tags` because the Amplify ISR cache
 * handler attaches it in `set()` (see `isr-cache-handler.cjs`) and Next.js
 * copies a cache entry's `data.headers` onto the App Router HTTP response. The
 * Pages Router serve path does *not* copy those headers onto the response, so
 * an ISR/SSG page rendered through Pages Router would reach the edge cache without the
 * `x-amplify-cache-tags` cache key and could never be purged on demand.
 *
 * This module closes that gap with a wrapper appended to the generated
 * `server.js` (by `compute_generator.ts`) that monkeypatches the outgoing HTTP
 * response and stamps `x-amplify-cache-tags: _AMPLIFY_/<path>` for Pages Router
 * ISR/SSG responses.
 */

/** Amplify purge-tag header. Must equal the literal in `isr-cache-handler.cjs`
 * so App Router and Pages Router emit the identical header name (enforced by a
 * drift guard in `test/pages-cache-tag.test.ts`). */
export const AMPLIFY_CACHE_TAGS_HEADER = "x-amplify-cache-tags";

/** Header Next.js sets only for getStaticProps-backed responses (ISR/SSG), verified across
 * Next 14.2 to 16.1 (this adapter's range). Its mere presence (HIT/STALE/MISS) is the signal that a Pages
 * Router response is taggable; the value is never inspected. A MISS is a
 * getStaticProps page being regenerated and is still taggable, which is why the
 * guard checks presence rather than allowlisting values. Absent for SSR and
 * fully-static responses. Re-verify on major Next bumps. */
export const NEXT_CACHE_HEADER = "x-nextjs-cache";

/** Prefix applied to the derived page path to form the Amplify purge tag. Defined
 * locally because `isr-cache-handler.cjs` carries no `_AMPLIFY_` literal (it only
 * re-emits `x-next-cache-tags` as `x-amplify-cache-tags`); this is the byte-match
 * to the native serve/purge convention. */
export const AMPLIFY_TAG_PREFIX = "_AMPLIFY_";

/**
 * Char allow-set the stamp and purge strip cache tags through, as the
 * complement of the canonical downstream cache-tag charset. It mirrors the
 * accept-or-reject filters (not rewriters) applied downstream by the edge
 * cache and the data-plane request validator, so a tag survives here exactly
 * as far as those two accept it.
 * The adapter emits the tag raw on both the stamp and the purge. Downstream
 * percent-encodes space and `%` symmetrically, so a raw tag yields a
 * byte-identical cache key (no encoding here, that would double-encode). Held
 * byte-identical to the copy in `isr-cache-handler.cjs` by the drift guard
 * in `test/pages-cache-tag.test.ts`. */
export const TAG_DISALLOW_PATTERN = /[^ %a-zA-Z0-9_.:=~/+@!$&()*-]/g;

/** Per-tag length cap, mirrors `isr-cache-handler.cjs` #L18. */
export const MAX_TAG_LENGTH = 256;

/** Max tags per header, mirrors `isr-cache-handler.cjs` #L19. */
export const MAX_TAG_COUNT = 128;

/**
 * Derives the page path that a purge tag should target from a request URL.
 *
 * The HTML page and its `/_next/data/<BUILD_ID>/<path>.json` sibling are two
 * separately edge-cached objects that must resolve to ONE tag, otherwise an
 * on-demand purge clears only half of the pair. The canonicalization below
 * makes both converge:
 *
 * 1. The query string is dropped.
 * 2. `basePath` (e.g. `/app`) is stripped first. Next.js prefixes both the HTML
 *    route and the `_next/data` route with `basePath`, so the data URL is
 *    `<basePath>/_next/data/<id>/<path>.json` (confirmed by the routing manifest
 *    where the data pattern is wrapped via `prependBasePath`, see
 *    `manifest_generator.ts`). Stripping it first lets the data regex match and
 *    aligns the HTML and data paths. `basePath` itself maps to `/`.
 * 3. A data request is mapped to the same `/<path>` as its HTML sibling, with
 *    the `index` data file mapping to `/`.
 * 4. A trailing slash is removed (except for root `/`), mirroring Next's
 *    `removeTrailingSlash`. HTML under `trailingSlash: true` arrives as `/isr/`
 *    while the inner data path is always `/isr`, so this is what makes the two
 *    converge.
 *
 * A missing or empty URL maps to `/`.
 */
export function pagePathFromUrl(url: string, basePath: string = ""): string {
  let path = (url || "/").split("?")[0];
  if (basePath && (path === basePath || path.startsWith(basePath + "/"))) {
    path = path.slice(basePath.length) || "/";
  }
  const dataMatch = path.match(/^\/_next\/data\/[^/]+\/(.*)\.json$/);
  if (dataMatch) {
    const inner = dataMatch[1];
    path = inner === "index" ? "/" : "/" + inner;
  }
  return path !== "/" && path.endsWith("/") ? path.slice(0, -1) : path;
}

/**
 * Serve-side replica of the on-demand purge's `prepareCacheTagsForPurge`
 * (`isr-cache-handler.cjs` #L131-L159), run on the stamp string
 * `AMPLIFY_TAG_PREFIX + pagePathFromUrl(...)`. The stamp header MUST be
 * byte-identical to what the purge emits for the same page, or the exact-string
 * cache key purge evicts nothing. The raw path desyncs three ways the purge handles:
 * a comma path (`/products/a,b`) splits into two cache keys, a path with a char
 * outside the downstream charset (`/blog/a#b`) is dropped whole, and a >256-char
 * path truncates. Running the identical split/detect-warn-skip/truncate/dedupe/cap
 * keeps parity for ALL inputs.
 *
 * The sanitize constants are parameters, not free references, because this
 * function is `.toString()`-serialized into the server.js installer IIFE where
 * only its arguments are in scope. This is the same self-contained discipline
 * {@link pagePathFromUrl} follows. Returns an array. The caller `.join(",")`s it
 * into the header, mirroring the App Router path (`isr-cache-handler.cjs` #L257).
 */
export function prepareCacheTagsForStamp(
  raw: string,
  disallowPattern: RegExp,
  maxLength: number,
  maxCount: number,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawPart of String(raw).split(",")) {
    // Percent-encode `[`/`]` before the charset check: Next.js dynamic-route
    // template tags carry brackets, which are out of charset, so without this
    // they were dropped whole. The encoding is written inline (rather than
    // shared with the purge-side helper) because this function is
    // `.toString()`-serialized into server.cjs and must stay self-contained;
    // the purge side applies the identical mapping, so the two agree.
    const part = rawPart.replace(/\[/g, "%5B").replace(/\]/g, "%5D");
    // Detect-warn-skip: drop a tag WHOLE if it carries any out-of-charset char.
    // Uses the byte-identical TAG_DISALLOW_PATTERN the purge uses
    // (isr-cache-handler.cjs #L148-L169, sync-checked by the drift guard in
    // test/pages-cache-tag.test.ts), so both sites make the same skip decision
    // and the stamp/purge parity holds. The console.warn is bare and
    // self-contained because this function is `.toString()`-serialized into
    // server.js with no host-logger closure.
    var offending = part.match(disallowPattern);
    if (offending) {
      var chars = [...new Set(offending)];
      console.warn(
        "[amplify-pages-cache-tag] Dropping cache tag " +
          JSON.stringify(part) +
          ": disallowed character(s) " +
          JSON.stringify(chars.join("")),
      );
      continue;
    }
    if (!part) continue;
    const truncated = part.slice(0, maxLength);
    if (seen.has(truncated)) continue;
    seen.add(truncated);
    result.push(truncated);
    if (result.length >= maxCount) break;
  }
  return result;
}

/**
 * Builds the JavaScript source that is injected verbatim into the generated
 * `server.js` to install the Pages Router cache-tag wrapper.
 *
 * The installer monkeypatches both `http.ServerResponse.prototype.writeHead` and
 * `.end`: Pages Router HTML flushes through `end` while `_next/data` responses
 * flush through `writeHead` (after which `headersSent` is true), so both entry
 * points must be hooked to catch the response before the headers go out. On each
 * response it stamps `x-amplify-cache-tags: _AMPLIFY_/<path>` only when the response
 * is an uncommitted ISR/SSG response ({@link NEXT_CACHE_HEADER} present) that has
 * not already been tagged ({@link AMPLIFY_CACHE_TAGS_HEADER} absent, so the App
 * Router emission is never clobbered). A module-level guard makes installation
 * idempotent.
 *
 * The patch is process-global: it monkeypatches the shared
 * `http.ServerResponse.prototype`, so every HTTP response in the server process
 * runs through it. Non-Next responses (e.g. the middleware health server) are
 * harmlessly ignored because they never carry {@link NEXT_CACHE_HEADER}.
 *
 * `basePath` is baked into the installer as a build-time constant (the same way
 * the header/prefix constants are) and passed to {@link pagePathFromUrl} at the
 * call site, so the runtime canonicalization strips it without the IIFE having
 * to reach for the inlined `nextConfig` in `server.js` scope.
 */
export function buildPagesCacheTagInstaller(basePath: string = ""): string {
  const pagePathSource = pagePathFromUrl.toString();
  const sanitizeSource = prepareCacheTagsForStamp.toString();
  // Leading `;` so the IIFE is safe to append after any preceding statement.
  // `appendPagesCacheTagWrapper` concatenates this onto the existing server.js
  // with only a newline. Next.js's native standalone server.js ends its last
  // statement WITHOUT a semicolon (`startServer(...).catch(...)`), so ASI would
  // not insert one before the `(`, and the result would parse as a call of the
  // `.catch(...)` return value. The `;` terminates the prior statement
  // regardless of its own punctuation.
  return `
;(function () {
  try {
    var http = require("http");
    if (http.ServerResponse.prototype.__amplifyPagesCacheTag) {
      return;
    }
    http.ServerResponse.prototype.__amplifyPagesCacheTag = true;

    var AMPLIFY_CACHE_TAGS_HEADER = ${JSON.stringify(AMPLIFY_CACHE_TAGS_HEADER)};
    var NEXT_CACHE_HEADER = ${JSON.stringify(NEXT_CACHE_HEADER)};
    var AMPLIFY_TAG_PREFIX = ${JSON.stringify(AMPLIFY_TAG_PREFIX)};
    var TAG_DISALLOW_PATTERN = ${TAG_DISALLOW_PATTERN.toString()};
    var MAX_TAG_LENGTH = ${JSON.stringify(MAX_TAG_LENGTH)};
    var MAX_TAG_COUNT = ${JSON.stringify(MAX_TAG_COUNT)};
    var BASE_PATH = ${JSON.stringify(basePath || "")};

    // Bind the serialized helpers to local vars so the call sites below do not
    // depend on the functions keeping their source names. The parens make this
    // work whether the build pipeline serializes them as named or anonymous
    // function expressions.
    var pagePathFromUrl = (${pagePathSource});
    var prepareCacheTagsForStamp = (${sanitizeSource});

    function stamp(res) {
      try {
        if (res.headersSent) {
          return;
        }
        if (res.getHeader(NEXT_CACHE_HEADER) == null) {
          return;
        }
        if (res.getHeader(AMPLIFY_CACHE_TAGS_HEADER) != null) {
          return;
        }
        var req = res.req;
        var url = req && req.url;
        res.setHeader(
          AMPLIFY_CACHE_TAGS_HEADER,
          prepareCacheTagsForStamp(
            AMPLIFY_TAG_PREFIX + pagePathFromUrl(url, BASE_PATH),
            TAG_DISALLOW_PATTERN,
            MAX_TAG_LENGTH,
            MAX_TAG_COUNT
          ).join(",")
        );
      } catch (err) {}
    }

    var proto = http.ServerResponse.prototype;
    var originalWriteHead = proto.writeHead;
    proto.writeHead = function () {
      stamp(this);
      return originalWriteHead.apply(this, arguments);
    };
    var originalEnd = proto.end;
    proto.end = function () {
      stamp(this);
      return originalEnd.apply(this, arguments);
    };
  } catch (err) {
    // A structural failure (e.g. the serialized helper not evaluating in the
    // injected scope) must self-disable the stamper, never throw out of
    // require("server.js") and crash server boot.
    console.warn("[amplify-pages-cache-tag] install failed:", err && err.message);
  }
})();
`;
}

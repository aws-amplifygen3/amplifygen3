/**
 * Pages Router on-demand purge for the Amplify Next.js adapter.
 *
 * `res.revalidate(path)` funnels through Next's router-server registry
 * (`registry[dir].revalidate`) before the render. Purging from `CacheHandler.set()`
 * is race-prone: under the Next v16 ResponseCache two-batcher an on-demand
 * revalidate can coalesce onto a concurrent in-flight render for the same path,
 * and Next does not propagate the on-demand flag into that render, so the terminal
 * `set()` is not guaranteed to run with the on-demand context. This module purges
 * at the registry `.revalidate` entry instead, upstream of the render and its
 * coalescing. A concurrent render (e.g. a cache-miss request) enters ResponseCache
 * via its own generator and never hits the registry, so the wrapper is
 * on-demand-only and the terminal `set()` no longer purges.
 *
 * Installed via an IIFE appended to the generated `server.cjs`, mirroring
 * `pages-cache-tag.ts`. The data-plane purge closure is reached through
 * `globalThis.__amplifyPurge` (same process), never re-serialized, resolved
 * lazily at call time inside the wrapped `.revalidate` (see the wrapper for why
 * the lookup is deferred). `pagePathFromUrl` is serialized so the purge tag
 * byte-matches the serve-side `_AMPLIFY_/<path>` cache key.
 */

import { pagePathFromUrl, AMPLIFY_TAG_PREFIX } from "./pages-cache-tag.js";

/** Global registry key Next uses to expose the bound router-server methods,
 * keyed by relative project dir. Source:
 * `next/dist/server/lib/router-utils/router-server-context`. */
export const ROUTER_SERVER_METHODS_SYMBOL_KEY = "@next/router-server-methods";

/** Resolved symbol, exported for tests that build a fake registry. */
export const ROUTER_SERVER_METHODS_SYMBOL = Symbol.for(
  ROUTER_SERVER_METHODS_SYMBOL_KEY,
);

interface PurgeDeps {
  hardPurgeTags: (tags: string[]) => unknown;
  tagPrefix: string;
}

/**
 * Fires a hard purge for the edge cache key of one on-demand page path.
 *
 * The registry `.revalidate` entry receives a request URL path (not a `set()`
 * key), so it canonicalizes via {@link pagePathFromUrl} (root `/`, `_next/data`,
 * `trailingSlash`, `basePath` all handled), byte-matching the serve-side stamp.
 * This is the directly unit-tested twin of the call inlined into the IIFE.
 */
export function purgeOnDemandPath(
  urlPath: string,
  basePath: string,
  deps: PurgeDeps,
): void {
  deps.hardPurgeTags([deps.tagPrefix + pagePathFromUrl(urlPath, basePath)]);
}

/**
 * Builds the JS source injected verbatim into `server.cjs` to install the wrapper.
 *
 * Wraps every `registry[dir].revalidate` and installs a Proxy set-trap so entries
 * added after install (Next writes them at the end of `initialize()`) are wrapped
 * too. Each call resolves `globalThis.__amplifyPurge` lazily and fires the purge if
 * present, then calls the original `.revalidate` regardless, inside try/catch so a
 * purge failure never throws into Next's flow.
 */
export function buildOnDemandPurgeInstaller(basePath: string = ""): string {
  // Serialize only the dependency-free `pagePathFromUrl`. `purgeOnDemandPath` is
  // not serialized: its import reference would be rewritten to a module accessor
  // undefined in the injected scope, so the one-line purge is inlined below.
  const pagePathSource = pagePathFromUrl.toString();
  // Leading `;` so appending after an ASI statement in server.cjs is safe (matches
  // buildPagesCacheTagInstaller).
  return `
;(function () {
  try {
    if (globalThis.__amplifyOnDemandPurgeInstalled) {
      return;
    }
    globalThis.__amplifyOnDemandPurgeInstalled = true;

    var AMPLIFY_TAG_PREFIX = ${JSON.stringify(AMPLIFY_TAG_PREFIX)};
    var BASE_PATH = ${JSON.stringify(basePath || "")};
    var REGISTRY_SYMBOL = Symbol.for(${JSON.stringify(
      ROUTER_SERVER_METHODS_SYMBOL_KEY,
    )});

    // Bind the serialized helper to a local var so the call site does not depend
    // on the function keeping its source name (esbuild keepNames / minify).
    var pagePathFromUrl = (${pagePathSource});

    function wrapEntry(entry) {
      if (!entry || typeof entry.revalidate !== "function") {
        return entry;
      }
      if (entry.__amplifyOnDemandPurgeWrapped) {
        return entry;
      }
      var original = entry.revalidate;
      entry.revalidate = function (cfg) {
        try {
          var urlPath = cfg && cfg.urlPath;
          if (urlPath != null) {
            // Resolve the purge closure lazily: config.cacheHandler is a path
            // string, so Next loads the cache-handler module that sets
            // globalThis.__amplifyPurge on the first request, after this IIFE ran
            // at boot. Capturing it at install time would always find it absent.
            var purge = globalThis.__amplifyPurge;
            if (purge && typeof purge.hardPurgeTags === "function") {
              purge
                .hardPurgeTags([AMPLIFY_TAG_PREFIX + pagePathFromUrl(urlPath, BASE_PATH)])
                .catch(function (err) {
                  console.error(
                    "[amplify-on-demand-purge] purge failed:",
                    err && err.message
                  );
                });
            } else {
              console.warn(
                "[amplify-on-demand-purge] purge skipped: __amplifyPurge.hardPurgeTags unavailable at revalidate time"
              );
            }
          }
        } catch (err) {
          console.error(
            "[amplify-on-demand-purge] purge failed (sync):",
            err && err.message
          );
        }
        return original.apply(this, arguments);
      };
      entry.__amplifyOnDemandPurgeWrapped = true;
      return entry;
    }

    var registry = globalThis[REGISTRY_SYMBOL];
    if (registry) {
      for (var key in registry) {
        if (Object.prototype.hasOwnProperty.call(registry, key)) {
          wrapEntry(registry[key]);
        }
      }
    } else {
      registry = {};
    }

    globalThis[REGISTRY_SYMBOL] = new Proxy(registry, {
      set: function (target, prop, value) {
        target[prop] = wrapEntry(value);
        return true;
      },
    });
  } catch (err) {
    // A structural failure (e.g. Symbol lookup or registry access throwing) must
    // self-disable the wrapper, never throw out of require("server.cjs") and crash
    // boot. A missing __amplifyPurge does not reach here: it is resolved lazily at
    // revalidate time, not at install.
    console.warn(
      "[amplify-on-demand-purge] install failed:",
      err && err.message
    );
  }
})();
`;
}

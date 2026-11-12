import fs from "node:fs";
import path from "node:path";

const NEXT_INTERNAL_TAG_PREFIX = "_N_T_";
const CACHE_TAGS_HEADER = "x-next-cache-tags";

/** The prerender fields this check reads; a subset of `PrerenderOutput`. */
export interface PrerenderCacheTagSource {
  pathname: string;
  fallback?: {
    initialHeaders?: Record<string, string | string[]>;
  };
}

function hasUserTag(tags: string | string[] | undefined): boolean {
  const list = Array.isArray(tags) ? tags.join(",") : (tags ?? "");
  return list
    .split(",")
    .some((t) => t && !t.startsWith(NEXT_INTERNAL_TAG_PREFIX));
}

/**
 * Whether a prerendered page carries a user-defined cache tag, in which case
 * it must be served by the compute (so tag purges reach it) rather than as a
 * plain static file.
 *
 * The tags come from the prerender's `x-next-cache-tags` header. Next's
 * adapter API reports a prerender's headers in `fallback.initialHeaders`,
 * which is the authoritative source and independent of where the build wrote
 * the page: Next <= 16.3 writes `<distDir>/server/app/<page>.meta`, and from
 * 16.4 an adapter build writes under `server/route-cache/...` instead. The
 * `.meta` file is read only when the headers are not reported.
 */
export function hasUserCacheTags(
  prerender: PrerenderCacheTagSource,
  distDir: string,
): boolean {
  const headers = prerender.fallback?.initialHeaders;
  if (headers) {
    const key = Object.keys(headers).find(
      (k) => k.toLowerCase() === CACHE_TAGS_HEADER,
    );
    return hasUserTag(key ? headers[key] : undefined);
  }
  const { pathname } = prerender;
  const metaPath = path.join(
    distDir,
    "server",
    "app",
    pathname === "/" ? "index.meta" : `${pathname.slice(1)}.meta`,
  );
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
    return hasUserTag(meta?.headers?.[CACHE_TAGS_HEADER]);
  } catch {
    return false;
  }
}

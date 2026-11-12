"use strict";

const crypto = require("crypto");
const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const MAX_TAG_COUNT = 128;
const MAX_TAG_LENGTH = 256;

const NEXT_CACHE_TAGS_HEADER = "x-next-cache-tags";
// Kept equal to AMPLIFY_CACHE_TAGS_HEADER in runtime/pages-cache-tag.ts (this
// hand-authored .cjs is copied verbatim and cannot import the TS constant). A
// drift guard in test/pages-cache-tag.test.ts fails if the two literals differ.
const AMPLIFY_CACHE_TAGS_HEADER = "x-amplify-cache-tags";

// Kept equal to AMPLIFY_TAG_PREFIX in runtime/pages-cache-tag.ts so the
// on-demand purge tag byte-matches the serve-side stamp (`_AMPLIFY_/<path>`).
const AMPLIFY_TAG_PREFIX = "_AMPLIFY_";

const START_CACHE_REVALIDATION_PATH = "/runtime/start-cache-revalidation";
const RESET_CACHE_PATH = "/runtime/reset-cache";
// SigV4 signing name for the cache invalidation API. AMPLIFY_DP_SIGNING_SERVICE
// overrides the default when the service is exposed under a different name.
const SIGNING_SERVICE = process.env.AMPLIFY_DP_SIGNING_SERVICE || "amplifygen3";
const SIGNING_ALGORITHM = "AWS4-HMAC-SHA256";
const DEFAULT_REGION = "us-east-1";
const REQUEST_TIMEOUT_MS = 5000;

const HEADER_CONTENT_TYPE = "content-type";
const HEADER_HOST = "host";
const HEADER_AMZ_DATE = "x-amz-date";
const HEADER_AMZ_SECURITY_TOKEN = "x-amz-security-token";

// Matches characters OUTSIDE the canonical downstream cache-tag charset. A tag
// carrying any such char is dropped WHOLE by prepareCacheTagsForPurge (detect-warn-skip),
// not stripped of the offending chars: stripping would mangle distinct tags
// (e.g. "blog#v2" -> "blogv2") and risk colliding two tags onto one cache key. The
// allowed set is the complement of the accept-or-reject filters (not rewriters)
// applied downstream by the edge cache and the data-plane request validator, so
// a tag survives here exactly as far as those two accept it.
// Byte-identical char class to the OpenNext adapter's TAG_DISALLOW_PATTERN
// (isr-cache-handler.cjs) and to the serve-side stamp's TAG_DISALLOW_PATTERN in
// runtime/pages-cache-tag.ts (sync-checked by the drift guard in
// test/pages-cache-tag.test.ts), so all three make the same skip decision. The
// trailing "-" is a literal hyphen.
const TAG_DISALLOW_PATTERN = /[^ %a-zA-Z0-9_.:=~/+@!$&()*-]/g;

// Brackets are outside TAG_DISALLOW_PATTERN's allowed set but appear in every
// Next.js dynamic-route template tag (`[city]`, `[...slug]`, `[[...slug]]`), so
// they are percent-encoded rather than dropped. Kept byte-identical to the copy
// in runtime/pages-cache-tag.ts (sync-checked by the drift guard in
// test/pages-cache-tag.test.ts).
const TAG_BRACKET_PATTERN = /[[\]]/g;
const TAG_BRACKET_ENCODINGS = { "[": "%5B", "]": "%5D" };

function encodeTagBrackets(tag) {
  return String(tag).replace(
    TAG_BRACKET_PATTERN,
    (char) => TAG_BRACKET_ENCODINGS[char],
  );
}

// `ExpirationPeriodSeconds` is server-validated as 0..31536000 (one year).
const MAX_EXPIRATION_PERIOD_SECONDS = 31536000;

let missingEnvWarned = false;
let missingUrlWarned = false;

const LOG_PREFIX = "[amplify-cache-handler]";

// Verbose request-flow logging, opt-in only. Off by default so the compute
// server's stdout carries the customer's own logs, not the handler's internal
// trace. Keep this predicate identical to the Astro cache provider's so the
// AMPLIFY_CACHE_DEBUG knob behaves the same across adapters.
const DEBUG_ENABLED = process.env.AMPLIFY_CACHE_DEBUG === "true";

function debug(...args) {
  if (!DEBUG_ENABLED) {
    return;
  }
  console.log(LOG_PREFIX, new Date().toISOString(), ...args);
}

/**
 * Regional cache invalidation API endpoint. The prod stage uses the bare
 * service subdomain; any other stage is appended as a suffix.
 * Kept byte-identical to the copy in the OpenNext adapter's
 * isr-cache-handler.cjs (sync-checked by the drift guard in
 * test/amplify-cache-handler.test.ts).
 */
function buildDpEndpoint(region, stage) {
  const stageSuffix = stage === "prod" ? "" : `-${stage}`;
  return `https://amplifygen3${stageSuffix}.${region}.api.aws`;
}

/**
 * Resolves the data-plane base URL. An explicit AMPLIFY_DP_BASE_URL (injected
 * by the platform at deploy time) always wins; when absent — public
 * self-hosted or local runs — the standard regional custom domain is
 * constructed from the region (AMPLIFY_DP_REGION, falling back to AWS_REGION)
 * and stage (AMPLIFY_DP_STAGE, defaulting to prod). Fails closed (callers
 * skip invalidation, warned once) only when no region is available either.
 */
function resolveDpBaseUrl() {
  const override = process.env.AMPLIFY_DP_BASE_URL;
  if (override) {
    return override;
  }
  const region = process.env.AMPLIFY_DP_REGION || process.env.AWS_REGION;
  if (!region) {
    if (!missingUrlWarned) {
      console.warn(
        `${LOG_PREFIX} AMPLIFY_DP_BASE_URL is not set and no region is available (AMPLIFY_DP_REGION/AWS_REGION), skipping cache invalidation`,
      );
      missingUrlWarned = true;
    }
    return null;
  }
  return buildDpEndpoint(region, process.env.AMPLIFY_DP_STAGE || "prod");
}

const NEXT_DEFAULT_EXPIRE_SECONDS = 31536000;
const ROUTE_HANDLER_KINDS = new Set(["APP_ROUTE", "ROUTE"]);
const STALE_WHILE_REVALIDATE_PATTERN =
  /(^|,)\s*stale-while-revalidate(=|\s*,|\s*$)/i;
const S_MAXAGE_PATTERN = /(^|,)\s*s-maxage\s*=\s*(\d+)/i;
const MAX_AGE_PATTERN = /(^|,)\s*max-age\s*=\s*(\d+)/i;
const NO_STALE_PATTERN =
  /no-store|no-cache|private|must-revalidate|proxy-revalidate/i;

function resolveRevalidateSeconds(ctx) {
  if (!ctx) return undefined;
  if (ctx.cacheControl && ctx.cacheControl.revalidate !== undefined) {
    return ctx.cacheControl.revalidate;
  }
  return ctx.revalidate;
}

const configuredExpireCache = { dir: undefined, seconds: undefined };

function loadConfiguredExpireSeconds(serverDistDir) {
  if (!serverDistDir) return undefined;
  if (configuredExpireCache.dir !== serverDistDir) {
    let seconds;
    try {
      const filesPath = path.join(
        serverDistDir,
        "..",
        "required-server-files.json",
      );
      const parsed = JSON.parse(fs.readFileSync(filesPath, "utf-8"));
      const expireTime = parsed && parsed.config && parsed.config.expireTime;
      seconds = typeof expireTime === "number" ? expireTime : undefined;
    } catch {
      seconds = undefined;
    }
    configuredExpireCache.seconds = seconds;
    configuredExpireCache.dir = serverDistDir;
  }
  return configuredExpireCache.seconds;
}

function resolveExpireSeconds(ctx, configuredExpireSeconds) {
  let expire = NEXT_DEFAULT_EXPIRE_SECONDS;
  if (ctx.cacheControl && typeof ctx.cacheControl.expire === "number") {
    expire = ctx.cacheControl.expire;
  } else if (typeof configuredExpireSeconds === "number") {
    expire = configuredExpireSeconds;
  }
  return Math.min(expire, NEXT_DEFAULT_EXPIRE_SECONDS);
}

function ensureRouteHandlerStaleWhileRevalidate(
  data,
  ctx,
  configuredExpireSeconds,
) {
  if (!data || !ROUTE_HANDLER_KINDS.has(data.kind) || !data.headers) return;
  const revalidate = resolveRevalidateSeconds(ctx);
  if (typeof revalidate !== "number" || revalidate <= 0) return;
  const expire = resolveExpireSeconds(ctx, configuredExpireSeconds);

  const headerName =
    Object.keys(data.headers).find(
      (name) => name.toLowerCase() === "cache-control",
    ) || "cache-control";
  const existing = data.headers[headerName];
  if (
    STALE_WHILE_REVALIDATE_PATTERN.test(existing || "") ||
    NO_STALE_PATTERN.test(existing || "")
  ) {
    return;
  }
  const headerTtl = resolveHeaderTtlSeconds(existing);
  if (headerTtl === 0) return;
  const freshness = headerTtl === undefined ? revalidate : headerTtl;
  if (expire <= freshness) return;
  const directives = existing ? [existing] : [];
  if (headerTtl === undefined) {
    directives.push(`s-maxage=${revalidate}`);
  }
  directives.push(`stale-while-revalidate=${expire - freshness}`);
  data.headers[headerName] = directives.join(", ");
}

function resolveHeaderTtlSeconds(cacheControl) {
  if (!cacheControl) return undefined;
  const match =
    cacheControl.match(S_MAXAGE_PATTERN) || cacheControl.match(MAX_AGE_PATTERN);
  return match ? Number(match[2]) : undefined;
}

// Monotonic counter so each get/set/revalidateTag invocation can be correlated
// across its start/decision/result log lines within a single server process.
let invocationSeq = 0;

debug("module loaded (handler initializing)", {
  pid: process.pid,
  node: process.version,
  cwd: process.cwd(),
  dirname: __dirname,
  dpBaseUrl: process.env.AMPLIFY_DP_BASE_URL || null,
  env: {
    AMPLIFY_PROJECT_NAME: Boolean(process.env.AMPLIFY_PROJECT_NAME),
    AMPLIFY_ENVIRONMENT_NAME: Boolean(process.env.AMPLIFY_ENVIRONMENT_NAME),
    AMPLIFY_CP_DEPLOYMENT_ID: Boolean(process.env.AMPLIFY_CP_DEPLOYMENT_ID),
    AWS_REGION: process.env.AWS_REGION || null,
    hasCredentials: Boolean(
      process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY,
    ),
  },
});

// One-entry memo of the deployment previewModeId. In Amplify one process serves
// one deployment, so serverDistDir is effectively constant and the manifest is
// read once (mirroring Next's getPrerenderManifest memoization). The undefined
// result is cached too, so a missing or unreadable manifest disables on-demand
// purge without re-reading on every request.
const previewModeIdCache = { dir: undefined, id: undefined };

function loadPreviewModeId(serverDistDir) {
  if (!serverDistDir) {
    return undefined;
  }
  if (previewModeIdCache.dir !== serverDistDir) {
    let previewModeId;
    try {
      const manifestPath = path.join(
        serverDistDir,
        "..",
        "prerender-manifest.json",
      );
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
      previewModeId = parsed && parsed.preview && parsed.preview.previewModeId;
    } catch (err) {
      debug("loadPreviewModeId failed (on-demand purge disabled)", {
        serverDistDir,
        error: err && err.message,
      });
      previewModeId = undefined;
    }
    previewModeIdCache.id = previewModeId;
    previewModeIdCache.dir = serverDistDir;
  }
  return previewModeIdCache.id;
}

function prepareCacheTagsForPurge(rawTags) {
  if (rawTags === null || rawTags === undefined) {
    return [];
  }

  const sources = Array.isArray(rawTags) ? rawTags : [rawTags];
  const candidates = [];
  for (const source of sources) {
    if (source === null || source === undefined) {
      continue;
    }
    for (const candidate of String(source).split(",")) {
      candidates.push(candidate);
    }
  }

  const seen = new Set();
  const result = [];

  for (const rawCandidate of candidates) {
    // Percent-encode `[`/`]` before the charset check. Next.js emits
    // dynamic-route template tags (`_N_T_/weather/[city]/page`, catch-alls like
    // `[...slug]`), and brackets are outside the allowed charset, so without
    // this they were dropped WHOLE and no layout-level / template-form
    // `revalidatePath` could ever match a dynamic route. `%` is in the charset,
    // so the encoded form survives; and because this one function serves BOTH
    // the serve-side stamp and the purge, the two sides encode identically and
    // the keys still match byte-for-byte. The edge cache and the data plane
    // both encode `%`->`%25` on their own side, symmetrically, so the extra
    // escaping round-trips without either end needing to know about brackets.
    const candidate = encodeTagBrackets(rawCandidate);
    // Detect-warn-skip: drop a tag WHOLE if it carries any out-of-charset char.
    // Uses the byte-identical TAG_DISALLOW_PATTERN the serve-side stamp uses
    // (runtime/pages-cache-tag.ts, sync-checked by the drift guard in
    // test/pages-cache-tag.test.ts), so both sites make the same skip decision
    // and the stamp/purge parity holds. `.match()` on the g-flagged pattern is
    // stateless and returns the array of offending chars or null; an empty
    // candidate matches nothing and falls through to the silent empty-drop.
    const offending = candidate.match(TAG_DISALLOW_PATTERN);
    if (offending) {
      const chars = [...new Set(offending)];
      console.warn(
        `${LOG_PREFIX} Dropping cache tag ${JSON.stringify(candidate)}: disallowed character(s) ${JSON.stringify(chars.join(""))}`,
      );
      continue;
    }
    if (!candidate) {
      continue;
    }
    const truncated = candidate.slice(0, MAX_TAG_LENGTH);
    if (seen.has(truncated)) {
      continue;
    }
    seen.add(truncated);
    result.push(truncated);
    if (result.length >= MAX_TAG_COUNT) {
      break;
    }
  }

  return result;
}

/**
 * Classifies a `cacheHandler.revalidateTag(tags, durations)` invocation into the
 * Amplify data-plane operation that matches the Next.js (>= 16.2) intent.
 *
 * Next.js signals intent through the `durations` argument (derived from the
 * resolved cacheLife profile / `revalidateTag` second argument):
 *
 *   - `durations` absent (deprecated single-arg `revalidateTag(tag)`, or
 *     `updateTag`) → the entry is expired immediately and the next request is a
 *     blocking revalidate / cache miss. This is a HARD purge → ResetCache.
 *   - `durations.expire === 0` (e.g. `revalidateTag(tag, { expire: 0 })` for
 *     webhooks) → immediate expiration. HARD purge → ResetCache.
 *   - `durations.expire` a positive integer within the data-plane accepted
 *     range (e.g. `profile="max"`) → mark stale and serve stale-while-revalidate
 *     for that many seconds. SOFT purge → StartCacheRevalidation with
 *     `ExpirationPeriodSeconds` set.
 *   - `durations.expire` otherwise absent/invalid, non-finite, or above
 *     MAX_EXPIRATION_PERIOD_SECONDS (e.g. the "default" profile's
 *     INFINITE_CACHE) → SOFT purge with no `ExpirationPeriodSeconds` (platform
 *     default soft-purge behavior).
 *
 * `durations.expire` is already expressed in seconds, matching the
 * StartCacheRevalidation `ExpirationPeriodSeconds` field.
 *
 * Returns `{ mode: "purge" }` for hard purges, or
 * `{ mode: "revalidate", expirationPeriod: number | null }` for soft purges.
 */
function classifyInvalidation(durations) {
  if (!durations || typeof durations !== "object") {
    return { mode: "purge" };
  }

  const expire = durations.expire;
  if (expire === 0) {
    return { mode: "purge" };
  }

  if (
    typeof expire === "number" &&
    Number.isInteger(expire) &&
    expire > 0 &&
    expire <= MAX_EXPIRATION_PERIOD_SECONDS
  ) {
    return { mode: "revalidate", expirationPeriod: expire };
  }

  return { mode: "revalidate", expirationPeriod: null };
}

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function getSigningKey(secretKey, date, region, service) {
  const kDate = hmac(`AWS4${secretKey}`, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

function signRequest(method, url, headers, body, region, service) {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  const sessionToken = process.env.AWS_SESSION_TOKEN;

  if (!accessKeyId || !secretAccessKey) {
    return headers;
  }

  const now = new Date();
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);

  const parsedUrl = new URL(url);
  const canonicalUri = parsedUrl.pathname;
  const canonicalQuerystring = parsedUrl.searchParams.toString();
  const payloadHash = sha256(body || "");

  const signedHeadersList = [HEADER_CONTENT_TYPE, HEADER_HOST, HEADER_AMZ_DATE];
  if (sessionToken) signedHeadersList.push(HEADER_AMZ_SECURITY_TOKEN);
  signedHeadersList.sort();

  const headerMap = {
    [HEADER_CONTENT_TYPE]: headers["Content-Type"] || "application/json",
    [HEADER_HOST]: parsedUrl.host,
    [HEADER_AMZ_DATE]: amzDate,
  };
  if (sessionToken) headerMap[HEADER_AMZ_SECURITY_TOKEN] = sessionToken;

  const canonicalHeaders = signedHeadersList
    .map((h) => `${h}:${headerMap[h]}\n`)
    .join("");
  const signedHeaders = signedHeadersList.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuerystring,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    SIGNING_ALGORITHM,
    amzDate,
    credentialScope,
    sha256(canonicalRequest),
  ].join("\n");

  const signingKey = getSigningKey(secretAccessKey, dateStamp, region, service);
  const signature = crypto
    .createHmac("sha256", signingKey)
    .update(stringToSign)
    .digest("hex");

  const authHeader = `${SIGNING_ALGORITHM} Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const signedHeaders_ = {
    ...headers,
    [HEADER_AMZ_DATE]: amzDate,
    Authorization: authHeader,
  };
  if (sessionToken) signedHeaders_[HEADER_AMZ_SECURITY_TOKEN] = sessionToken;

  return signedHeaders_;
}

/**
 * POSTs a JSON body to an Amplify data-plane endpoint, signing with SigV4 when AWS
 * credentials are present. Resolves on a < 400 response; rejects on transport
 * errors, timeouts, or status >= 400. Callers are expected to swallow rejection
 * so cache invalidation never throws into Next.js.
 */
async function postToDataPlane(dpBaseUrl, apiPath, body, apiName) {
  const endpoint = new URL(`${dpBaseUrl}${apiPath}`);
  const payload = JSON.stringify(body);

  // Explicit region wins; deriving it from the endpoint hostname is a
  // fallback that only works for *.<region>.amazonaws.com URLs.
  const regionMatch = endpoint.hostname.match(
    /\.([a-z]{2}-[a-z]+-\d)\.(?:amazonaws\.com|api\.aws)/,
  );
  const region =
    process.env.AMPLIFY_DP_REGION ||
    (regionMatch ? regionMatch[1] : process.env.AWS_REGION || DEFAULT_REGION);

  const baseHeaders = {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(payload)),
  };

  const signedHeaders = signRequest(
    "POST",
    endpoint.toString(),
    baseHeaders,
    payload,
    region,
    SIGNING_SERVICE,
  );

  const mod = endpoint.protocol === "https:" ? https : http;

  const startedAt = Date.now();
  debug("data-plane request →", {
    api: apiName,
    method: "POST",
    url: endpoint.toString(),
    region,
    signed: Boolean(signedHeaders.Authorization),
    bodyBytes: Buffer.byteLength(payload),
    body,
  });

  await new Promise((resolve, reject) => {
    const req = mod.request(
      endpoint,
      { method: "POST", headers: signedHeaders },
      (res) => {
        let responseBody = "";
        res.on("data", (chunk) => {
          responseBody += chunk;
        });
        res.on("end", () => {
          if (res.statusCode >= 400) {
            debug("data-plane response failed", {
              api: apiName,
              status: res.statusCode,
              ms: Date.now() - startedAt,
              body: responseBody.slice(0, 500),
            });
            reject(
              new Error(
                `${apiName} returned ${res.statusCode}: ${responseBody}`,
              ),
            );
          } else {
            debug("data-plane response ok", {
              api: apiName,
              status: res.statusCode,
              ms: Date.now() - startedAt,
            });
            resolve();
          }
        });
      },
    );
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      debug("data-plane request timed out", {
        api: apiName,
        ms: Date.now() - startedAt,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      req.destroy(new Error(`${apiName} request timed out`));
    });
    req.on("error", (err) => {
      debug("data-plane transport error", {
        api: apiName,
        ms: Date.now() - startedAt,
        error: err && err.message,
      });
      reject(err);
    });
    req.write(payload);
    req.end();
  });
}

/**
 * Hard-purges (ResetCache) the given cache tags via the Amplify data-plane. This
 * is the single hard-purge code path shared by `revalidateTag` (immediate
 * expiration) and `set` (Pages Router on-demand revalidate). Applies the same
 * missing-env guard as `revalidateTag` and sends no `ExpirationPeriodSeconds` (a
 * hard purge has none). Rejects on transport/HTTP failure so callers can swallow
 * it.
 */
async function hardPurgeTags(cacheTags, id) {
  const projectName = process.env.AMPLIFY_PROJECT_NAME;
  const environmentName = process.env.AMPLIFY_ENVIRONMENT_NAME;
  const deploymentId = process.env.AMPLIFY_CP_DEPLOYMENT_ID;

  if (!projectName || !environmentName || !deploymentId) {
    debug("hardPurgeTags() ← skip (missing env vars)", {
      id,
      AMPLIFY_PROJECT_NAME: Boolean(projectName),
      AMPLIFY_ENVIRONMENT_NAME: Boolean(environmentName),
      AMPLIFY_CP_DEPLOYMENT_ID: Boolean(deploymentId),
    });
    if (!missingEnvWarned) {
      console.warn(
        `${LOG_PREFIX} Missing env vars (AMPLIFY_PROJECT_NAME, AMPLIFY_ENVIRONMENT_NAME, AMPLIFY_CP_DEPLOYMENT_ID), skipping cache invalidation`,
      );
      missingEnvWarned = true;
    }
    return;
  }

  const dpBaseUrl = resolveDpBaseUrl();
  if (!dpBaseUrl) {
    debug("hardPurgeTags() ← skip (AMPLIFY_DP_BASE_URL not set)", { id });
    return;
  }

  const body = {
    AppName: projectName,
    EnvironmentName: environmentName,
    DeploymentId: deploymentId,
    CacheTags: prepareCacheTagsForPurge(cacheTags),
  };

  await postToDataPlane(dpBaseUrl, RESET_CACHE_PATH, body, "ResetCache API");
}

// Suffixes Next writes next to a prerendered app page, from next/dist/lib/constants.
const NEXT_META_SUFFIX = ".meta";
const RSC_SUFFIX = ".rsc";
const RSC_SEGMENTS_DIR_SUFFIX = ".segments";
const RSC_SEGMENT_SUFFIX = ".segment.rsc";

/**
 * Where Next 16.4+ keeps the prerendered output of an adapter build: under
 * `<serverDistDir>/route-cache/<kind>/<sha256 of the source route>/$<page>`
 * rather than `<serverDistDir>/app/<page>`, and the cache key it asks for
 * already carries that prefix (next/dist/server/lib/route-cache-key).
 */
const ROUTE_CACHE_PREFIX = "/route-cache/";

/**
 * The directory the artifacts for `key` live under, and the path of the one
 * with `suffix`. Mirrors `getFilePath` in Next's file-system cache: a scoped
 * key is rooted at `serverDistDir` itself, any other key under its `app/`.
 */
function appPageRoot(serverDistDir, key) {
  return key.startsWith(ROUTE_CACHE_PREFIX)
    ? path.resolve(serverDistDir)
    : path.resolve(serverDistDir, "app");
}

/** The on-disk path of a prerendered app-page artifact for cache key `key`. */
function appPagePath(serverDistDir, key, suffix) {
  // Keys are route paths (`/blog/post`, `/`); `/` is written as `index`. A
  // scoped key arrives already normalized (`.../$/index` for the root route).
  const rel = key === "/" ? "/index" : key;
  return path.join(appPageRoot(serverDistDir, key), `${rel}${suffix}`);
}

/**
 * The incremental-cache entry for the prerendered shell of a partially
 * prerendered app page, read from the compute bundle the way Next's
 * file-system cache reads it, or `undefined` when no prerender exists for
 * `key` (a dynamic PPR route without a prerendered fallback) or the files are
 * incomplete. Shape per next/dist/server/response-cache/types: `html` and
 * `postponed` come from `<key>.html` and `<key>.meta`; `rscData` is read only
 * when the page did not postpone (a postponed page has no complete RSC
 * payload); segment prefetch data is collected when `meta.segmentPaths` lists
 * it. A fallback-shell lookup (`ctx.isFallback`) reads no RSC data either.
 *
 * The files are build output: nothing in the compute writes them (this
 * handler's `set()` touches no disk), so a shell is immutable for the life of
 * the deployment and is read once per key and variant. Only hits are kept:
 * the set of prerendered pages is fixed by the build, so the memo is bounded
 * by it. A miss is not kept, because for a dynamic PPR route (`/blog/[slug]`)
 * the key is the concrete request path, and memoizing misses would grow the
 * map by one entry per distinct path requested. A miss costs two failed opens.
 * The memo holds the promise so concurrent first requests share one read; a
 * promise that settles to a miss or an error is removed.
 */
const prerenderMemo = new Map();

function readPrerenderedAppPage(serverDistDir, key, ctx) {
  if (!serverDistDir || typeof key !== "string" || !key.startsWith("/")) {
    return Promise.resolve(undefined);
  }
  const variant = ctx.isFallback ? "fallback" : "full";
  const memoKey = `${serverDistDir}\u0000${variant}\u0000${key}`;
  let pending = prerenderMemo.get(memoKey);
  if (!pending) {
    pending = readPrerenderedAppPageUncached(serverDistDir, key, ctx).then(
      (entry) => {
        if (entry === undefined) prerenderMemo.delete(memoKey);
        return entry;
      },
      (err) => {
        prerenderMemo.delete(memoKey);
        throw err;
      },
    );
    prerenderMemo.set(memoKey, pending);
  }
  return pending;
}

async function readPrerenderedAppPageUncached(serverDistDir, key, ctx) {
  const fsp = fs.promises;
  // Keep the read inside the output directory the key belongs to.
  const rootDir = appPageRoot(serverDistDir, key);
  const htmlPath = path.resolve(appPagePath(serverDistDir, key, ".html"));
  if (!htmlPath.startsWith(rootDir + path.sep)) return undefined;
  let html;
  let meta;
  let mtimeMs;
  try {
    const [htmlBuf, stat, metaText] = await Promise.all([
      fsp.readFile(htmlPath),
      fsp.stat(htmlPath),
      fsp.readFile(appPagePath(serverDistDir, key, NEXT_META_SUFFIX), "utf8"),
    ]);
    html = htmlBuf;
    mtimeMs = stat.mtimeMs;
    meta = JSON.parse(metaText);
  } catch (err) {
    debug("readPrerenderedAppPage ← no prerender on disk", {
      key,
      error: err && err.code,
    });
    return undefined;
  }
  const postponed =
    meta && typeof meta.postponed === "string" ? meta.postponed : undefined;
  let rscData;
  if (!ctx.isFallback && postponed === undefined) {
    rscData = await fsp
      .readFile(appPagePath(serverDistDir, key, RSC_SUFFIX))
      .catch(() => undefined);
  }
  let segmentData;
  if (meta && Array.isArray(meta.segmentPaths)) {
    segmentData = new Map();
    const segmentsDir = appPagePath(
      serverDistDir,
      key,
      RSC_SEGMENTS_DIR_SUFFIX,
    );
    await Promise.all(
      meta.segmentPaths.map(async (segmentPath) => {
        try {
          segmentData.set(
            segmentPath,
            await fsp.readFile(
              path.join(segmentsDir, `${segmentPath}${RSC_SEGMENT_SUFFIX}`),
            ),
          );
        } catch {
          // Treated by Next as a dynamic segment without a prefetch.
        }
      }),
    );
  }
  return {
    lastModified:
      meta && typeof meta.routeCacheLastModified === "number"
        ? meta.routeCacheLastModified
        : Math.floor(mtimeMs),
    value: {
      kind: "APP_PAGE",
      html: html.toString("utf8"),
      rscData,
      postponed,
      headers: meta ? meta.headers : undefined,
      status: meta ? meta.status : undefined,
      segmentData,
    },
    cacheControl: meta ? meta.cacheControl : undefined,
  };
}

class CacheHandler {
  constructor(options) {
    this.instanceId = ++invocationSeq;
    this._previewModeId = loadPreviewModeId(options && options.serverDistDir);
    this._configuredExpireSeconds = loadConfiguredExpireSeconds(
      options && options.serverDistDir,
    );
    this._serverDistDir = options && options.serverDistDir;
    debug("CacheHandler constructed", {
      instanceId: this.instanceId,
      optionKeys:
        options && typeof options === "object" ? Object.keys(options) : null,
      hasPreviewModeId: Boolean(this._previewModeId),
    });
  }

  async get(key, ctx) {
    const id = ++invocationSeq;
    debug("get() →", {
      id,
      key,
      kind: ctx && ctx.kind,
      tags: ctx && ctx.tags,
      softTags: ctx && ctx.softTags,
      isFallback: ctx && ctx.isFallback,
    });
    // One read path exists: the prerendered shell of a partially prerendered
    // (PPR) page. Next asks the incremental cache for it on every request to
    // such a page and resumes the postponed render from `meta.postponed`. A
    // miss there does not fall back to a dynamic render; it makes Next rerun
    // the whole page under runtime rules, which fails for content that is
    // only valid as a build-time prerender. Next's own file-system cache reads
    // these files from `<serverDistDir>/app`; the compute bundle keeps them,
    // so the same read is done here, for this one case only.
    //
    // Everything else stays a miss: ISR pages, route handlers and fetch
    // entries are cached by the platform edge, so Next must treat them as
    // not-locally-cached and render.
    if (ctx && ctx.kind === "APP_PAGE" && ctx.isRoutePPREnabled) {
      const entry = await readPrerenderedAppPage(this._serverDistDir, key, ctx);
      if (entry) {
        debug("get() ← prerendered PPR shell", {
          id,
          key,
          hasPostponed: typeof entry.value.postponed === "string",
          segments: entry.value.segmentData ? entry.value.segmentData.size : 0,
        });
        return entry;
      }
    }
    debug("get() ← null (delegating to platform cache)", { id, key });
    return null;
  }

  async set(key, data, ctx) {
    const id = ++invocationSeq;
    debug("set() →", {
      id,
      key,
      kind: ctx && ctx.kind,
      ctxTags: ctx && ctx.tags,
      cacheControl: ctx && ctx.cacheControl,
      headerTags:
        data && data.headers ? data.headers[NEXT_CACHE_TAGS_HEADER] : undefined,
    });
    try {
      ensureRouteHandlerStaleWhileRevalidate(
        data,
        ctx,
        this._configuredExpireSeconds,
      );

      // Only revalidatable (ISR) content participates in tag-based
      // invalidation. Next.js serves fully static content with
      // `ctx.cacheControl.revalidate === false`; such responses are immutable
      // for the lifetime of the deployment and must not emit cache tags
      // (otherwise the edge cache would track tags for content that can never be
      // revalidated). A missing `cacheControl` (e.g. direct unit invocation)
      // is treated as eligible so callers that do not supply it still emit.
      if (ctx && ctx.cacheControl && ctx.cacheControl.revalidate === false) {
        debug("set() ← skip (static, revalidate=false)", { id, key });
        return;
      }

      let rawTags;
      if (ctx && Array.isArray(ctx.tags) && ctx.tags.length > 0) {
        rawTags = ctx.tags;
      } else if (data && data.headers && data.headers[NEXT_CACHE_TAGS_HEADER]) {
        rawTags = data.headers[NEXT_CACHE_TAGS_HEADER];
      } else {
        debug("set() ← skip (no tags from ctx or header)", { id, key });
        return;
      }

      const sanitized = prepareCacheTagsForPurge(rawTags);
      if (sanitized.length === 0) {
        debug("set() ← skip (no tags after sanitize)", { id, key, rawTags });
        return;
      }

      if (!data || !data.headers) {
        debug("set() ← skip (no data.headers to attach tags)", { id, key });
        return;
      }

      data.headers[AMPLIFY_CACHE_TAGS_HEADER] = sanitized.join(",");
      debug("set() ← emitted x-amplify-cache-tags", {
        id,
        key,
        tags: sanitized,
      });
    } catch (err) {
      debug("set() failed", { id, key, error: err && err.message });
      console.warn(`${LOG_PREFIX} set() failed:`, err);
    }
  }

  async revalidateTag(tags, durations) {
    const id = ++invocationSeq;
    debug("revalidateTag() →", { id, tags, durations });
    const projectName = process.env.AMPLIFY_PROJECT_NAME;
    const environmentName = process.env.AMPLIFY_ENVIRONMENT_NAME;
    const deploymentId = process.env.AMPLIFY_CP_DEPLOYMENT_ID;

    if (!projectName || !environmentName || !deploymentId) {
      debug("revalidateTag() ← skip (missing env vars)", {
        id,
        AMPLIFY_PROJECT_NAME: Boolean(projectName),
        AMPLIFY_ENVIRONMENT_NAME: Boolean(environmentName),
        AMPLIFY_CP_DEPLOYMENT_ID: Boolean(deploymentId),
      });
      if (!missingEnvWarned) {
        console.warn(
          `${LOG_PREFIX} Missing env vars (AMPLIFY_PROJECT_NAME, AMPLIFY_ENVIRONMENT_NAME, AMPLIFY_CP_DEPLOYMENT_ID), skipping cache invalidation`,
        );
        missingEnvWarned = true;
      }
      return;
    }

    const dpBaseUrl = resolveDpBaseUrl();
    if (!dpBaseUrl) {
      debug("revalidateTag() ← skip (AMPLIFY_DP_BASE_URL not set)", { id });
      return;
    }

    const cacheTags = prepareCacheTagsForPurge(tags);
    if (cacheTags.length === 0) {
      debug("revalidateTag() ← skip (no tags after sanitize)", { id, tags });
      return;
    }

    // Map the Next.js invalidation intent to the matching Amplify data-plane API:
    // immediate expiration -> ResetCache (hard), stale-while-revalidate ->
    // StartCacheRevalidation (soft, optionally bounded by
    // ExpirationPeriodSeconds).
    const invalidation = classifyInvalidation(durations);

    debug("revalidateTag() classified", {
      id,
      tags: cacheTags,
      mode: invalidation.mode,
      api:
        invalidation.mode === "purge"
          ? "ResetCache API"
          : "StartCacheRevalidation API",
      expirationPeriod:
        invalidation.mode === "revalidate"
          ? invalidation.expirationPeriod
          : undefined,
    });

    try {
      if (invalidation.mode === "purge") {
        await hardPurgeTags(cacheTags, id);
      } else {
        const body = {
          AppName: projectName,
          EnvironmentName: environmentName,
          DeploymentId: deploymentId,
          CacheTags: cacheTags,
        };
        if (invalidation.expirationPeriod !== null) {
          body.ExpirationPeriodSeconds = invalidation.expirationPeriod;
        }
        await postToDataPlane(
          dpBaseUrl,
          START_CACHE_REVALIDATION_PATH,
          body,
          "StartCacheRevalidation API",
        );
      }
      debug("revalidateTag() ← done", { id, mode: invalidation.mode });
    } catch (err) {
      debug("revalidateTag() failed", { id, error: err && err.message });
      console.error(`${LOG_PREFIX} revalidateTag() failed:`, err);
    }
  }

  resetRequestCache() {
    debug("resetRequestCache()");
  }
}

CacheHandler.prepareCacheTagsForPurge = prepareCacheTagsForPurge;

// Expose the data-plane purge closure for the Pages Router on-demand purge
// wrapper (runtime/pages-on-demand-purge.ts), which is injected into server.cjs
// and runs in this same process. Reusing the seam Next uses for its own
// intra-compute globals keeps the 5-fn/~12-const data-plane client here, with no
// second copy inlined into the injected wrapper.
globalThis.__amplifyPurge = { hardPurgeTags, loadPreviewModeId };

module.exports = CacheHandler;

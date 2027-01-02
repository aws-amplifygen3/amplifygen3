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
// SigV4 signing name for the cache invalidation API.
const SIGNING_SERVICE = "amplifygen3";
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
 * Production cache invalidation API endpoint for a region. Non-production
 * stages use a different host; the platform injects it as AMPLIFY_API_ENDPOINT
 * there, so this function is only reached when no override is set.
 * Kept byte-identical between the Next.js and OpenNext handlers and in sync
 * with the Astro cache provider (drift guard in
 * test/amplify-cache-handler.test.ts).
 */
function buildApiEndpoint(region) {
  return `https://amplifygen3.${region}.api.aws`;
}

/**
 * Region of the cache invalidation API. The compute runs in the app's region,
 * so Lambda's AWS_REGION is the region to call; it is absent only in local
 * runs outside Lambda.
 */
function resolveRegion() {
  return process.env.AWS_REGION || null;
}

/**
 * Resolves the cache invalidation API base URL. An explicit AMPLIFY_API_ENDPOINT
 * (injected by the platform only on non-production stages) always wins; when
 * absent the standard regional endpoint is built from the resolved region.
 * Fails closed (callers skip invalidation, warned once) only when
 * no region is available either.
 */
function resolveApiBaseUrl() {
  const override = process.env.AMPLIFY_API_ENDPOINT;
  if (override) {
    return override;
  }
  const region = resolveRegion();
  if (!region) {
    if (!missingUrlWarned) {
      console.warn(
        `${LOG_PREFIX} AMPLIFY_API_ENDPOINT is not set and AWS_REGION is not set, skipping cache invalidation`,
      );
      missingUrlWarned = true;
    }
    return null;
  }
  return buildApiEndpoint(region);
}

/**
 * Deployment identity carried in every cache invalidation request body. Read
 * from the platform-injected AMPLIFY_APP_NAME / AMPLIFY_ENVIRONMENT_NAME /
 * AMPLIFY_DEPLOYMENT_ID. Returns null (warning once) when any field is
 * missing.
 */
function resolveDeploymentIdentity() {
  const appName = process.env.AMPLIFY_APP_NAME;
  const environmentName = process.env.AMPLIFY_ENVIRONMENT_NAME;
  const deploymentId = process.env.AMPLIFY_DEPLOYMENT_ID;
  if (appName && environmentName && deploymentId) {
    return {
      AppName: appName,
      EnvironmentName: environmentName,
      DeploymentId: deploymentId,
    };
  }
  if (!missingEnvWarned) {
    console.warn(
      `${LOG_PREFIX} Missing env vars (AMPLIFY_APP_NAME, AMPLIFY_ENVIRONMENT_NAME, AMPLIFY_DEPLOYMENT_ID), skipping cache invalidation`,
    );
    missingEnvWarned = true;
  }
  return null;
}

function identityEnvPresence() {
  return {
    AMPLIFY_APP_NAME: Boolean(process.env.AMPLIFY_APP_NAME),
    AMPLIFY_ENVIRONMENT_NAME: Boolean(process.env.AMPLIFY_ENVIRONMENT_NAME),
    AMPLIFY_DEPLOYMENT_ID: Boolean(process.env.AMPLIFY_DEPLOYMENT_ID),
  };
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
  apiEndpoint: process.env.AMPLIFY_API_ENDPOINT || null,
  env: {
    ...identityEnvPresence(),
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
async function postToDataPlane(apiBaseUrl, apiPath, body, apiName) {
  const endpoint = new URL(`${apiBaseUrl}${apiPath}`);
  const payload = JSON.stringify(body);

  // The endpoint hostname names the region for *.<region>.amazonaws.com and
  // *.<region>.api.aws URLs; AWS_REGION covers any other override.
  const regionMatch = endpoint.hostname.match(
    /\.([a-z]{2}-[a-z]+-\d)\.(?:amazonaws\.com|api\.aws)/,
  );
  const region = regionMatch
    ? regionMatch[1]
    : process.env.AWS_REGION || DEFAULT_REGION;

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
  const identity = resolveDeploymentIdentity();
  if (!identity) {
    debug("hardPurgeTags() ← skip (missing env vars)", {
      id,
      ...identityEnvPresence(),
    });
    return;
  }

  const apiBaseUrl = resolveApiBaseUrl();
  if (!apiBaseUrl) {
    debug("hardPurgeTags() ← skip (no API endpoint)", { id });
    return;
  }

  const body = {
    ...identity,
    CacheTags: prepareCacheTagsForPurge(cacheTags),
  };

  await postToDataPlane(apiBaseUrl, RESET_CACHE_PATH, body, "ResetCache API");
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

function hasUnresolvedParamSegment(key) {
  return key.includes("[");
}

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
  // Pinned fresh with the tags header stripped: an updateTag-expired shell
  // would re-enter the runtime template prerender that CLIENT_HOOK_DYNAMICs.
  let headers = meta ? meta.headers : undefined;
  if (headers && headers[NEXT_CACHE_TAGS_HEADER] !== undefined) {
    headers = { ...headers };
    delete headers[NEXT_CACHE_TAGS_HEADER];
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
      headers,
      status: meta ? meta.status : undefined,
      segmentData,
    },
    cacheControl: { revalidate: false },
  };
}

// The serverDistDir of the most recently constructed handler. One process
// serves one deployment, so every handler sees the same directory.
let lastServerDistDir;

/**
 * ISR fallback (issue #153). The edge cache is the only store, so an ISR page
 * whose render throws on an edge miss has no previous entry for Next to keep
 * serving, and the viewer gets a 500. The server wrapper
 * (runtime/isr-fallback.ts, installed in server.cjs) re-runs such a request
 * inside the shared AsyncLocalStorage; under that flag `get()` returns this
 * instance's last good render of the key, else the build-time prerender.
 *
 * Outside the flag nothing changes: `get()` still misses, so every edge miss
 * renders and a fresh build copy is never served over a working render.
 *
 * The storage is shared through globalThis because the wrapper and this module
 * are loaded separately (the wrapper from server.cjs, this file by Next).
 */
const ISR_FALLBACK_STORAGE_KEY = "__amplifyIsrFallbackStorage";
const ISR_FALLBACK_GLOBAL = "__amplifyIsrFallback";
// The response header naming a fallback's source. The server wrapper owns the
// name (ISR_FALLBACK_HEADER in runtime/isr-fallback.ts) and publishes it here
// when it installs; a fallback is only ever served after that.
const ISR_FALLBACK_HEADER_KEY = "__amplifyIsrFallbackHeader";

function fallbackHeaderName() {
  const name = globalThis[ISR_FALLBACK_HEADER_KEY];
  return typeof name === "string" && name ? name : undefined;
}
// App Router only. A Pages Router render error is answered through the error
// page, which replaces Next's matched route before anything is sent, so the
// wrapper can never tell which page failed.
const ISR_FALLBACK_KINDS = new Set(["APP_PAGE"]);

function isrFallbackStorage() {
  if (!globalThis[ISR_FALLBACK_STORAGE_KEY]) {
    const { AsyncLocalStorage } = require("async_hooks");
    globalThis[ISR_FALLBACK_STORAGE_KEY] = new AsyncLocalStorage();
  }
  return globalThis[ISR_FALLBACK_STORAGE_KEY];
}

function isFallbackRequest() {
  const store = isrFallbackStorage().getStore();
  return Boolean(store && store.fallback);
}

// The fallback copy is cached at the edge for as long as Next's own
// retained-entry path keeps a failed regeneration's previous value
// (next/dist/server/response-cache retainPreviousCacheEntry: 3 to 30 s), not
// for the route's full revalidate: the copy can be as old as the deployment.
const FALLBACK_MIN_REVALIDATE_SECONDS = 3;
const FALLBACK_MAX_REVALIDATE_SECONDS = 30;

function fallbackCacheControl(revalidate, expire) {
  // A `revalidate: false` page's build copy is its current content, so it
  // takes the longest of the window.
  const seconds = Math.min(
    Math.max(
      typeof revalidate === "number"
        ? revalidate
        : FALLBACK_MAX_REVALIDATE_SECONDS,
      FALLBACK_MIN_REVALIDATE_SECONDS,
    ),
    FALLBACK_MAX_REVALIDATE_SECONDS,
  );
  return {
    revalidate: seconds,
    expire:
      typeof expire === "number" ? Math.max(seconds + 3, expire) : undefined,
  };
}

/**
 * The page path a response-cache key names: `/demo` for a plain key (Next
 * 16.2/16.3), and the part after `/$` for a scoped route-cache key (16.4+),
 * where the root route is `/$/index`.
 */
function pagePathFromKey(key) {
  if (typeof key !== "string") return undefined;
  let rel = key;
  if (key.startsWith(ROUTE_CACHE_PREFIX)) {
    const marker = key.indexOf("/$");
    if (marker === -1) return undefined;
    rel = key.slice(marker + 2) || "/";
  }
  // Invert next/dist/shared/lib/page-path/normalize-page-path: `/` is stored
  // as `/index`, and a concrete page under `/index` gains one more `/index`.
  if (rel === "/index") return "/";
  if (rel.startsWith("/index/")) return rel.slice("/index".length);
  return rel;
}

/**
 * Prerendered routes that can be served as a fallback, from the compute's own
 * prerender-manifest.json (the file Next reads at runtime): concrete paths
 * only, so a dynamic path generated at runtime is never retried for a build
 * copy that does not exist. Partially prerendered routes are left out: their
 * build output is a shell to resume, not a page. Read once per serverDistDir.
 */
const fallbackRoutesCache = { dir: undefined, routes: undefined };

function loadFallbackRoutes(serverDistDir) {
  if (!serverDistDir) return new Map();
  if (fallbackRoutesCache.dir !== serverDistDir) {
    const routes = new Map();
    try {
      const parsed = JSON.parse(
        fs.readFileSync(
          path.join(serverDistDir, "..", "prerender-manifest.json"),
          "utf-8",
        ),
      );
      for (const [route, entry] of Object.entries(
        (parsed && parsed.routes) || {},
      )) {
        if (!entry || entry.renderingMode === "PARTIALLY_STATIC") continue;
        if (entry.experimentalPPR) continue;
        const revalidate = entry.initialRevalidateSeconds;
        if (typeof revalidate !== "number" && revalidate !== false) continue;
        routes.set(route, {
          revalidate,
          expire:
            typeof entry.initialExpireSeconds === "number"
              ? entry.initialExpireSeconds
              : undefined,
          isAppPage:
            typeof entry.dataRoute === "string" &&
            entry.dataRoute.endsWith(RSC_SUFFIX),
        });
      }
    } catch (err) {
      // Not cached, so a transient read error is retried on the next call.
      debug("loadFallbackRoutes failed", {
        serverDistDir,
        error: err && err.message,
      });
      return routes;
    }
    fallbackRoutesCache.routes = routes;
    fallbackRoutesCache.dir = serverDistDir;
  }
  return fallbackRoutesCache.routes;
}

/**
 * Per-instance last good render of each ISR key, filled by `set()` (including
 * Next's retainPreviousCacheEntry re-sets) and read only under the fallback
 * flag. Bounded by an estimate of the bytes it holds; least recently used
 * entries go first. One process serves one deployment, but the key still
 * carries the deployment id so a reused process can never cross deployments.
 */
const DEFAULT_LAST_GOOD_MAX_BYTES = 32 * 1024 * 1024;

function lastGoodMaxBytes() {
  const raw = Number(process.env.AMPLIFY_ISR_FALLBACK_CACHE_BYTES);
  return Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : DEFAULT_LAST_GOOD_MAX_BYTES;
}

function byteLength(value) {
  if (value === undefined || value === null) return 0;
  if (Buffer.isBuffer(value)) return value.length;
  if (typeof value === "string") return Buffer.byteLength(value);
  if (value instanceof Map) {
    let total = 0;
    for (const [k, v] of value) total += byteLength(k) + byteLength(v);
    return total;
  }
  if (typeof value === "object") {
    try {
      return Buffer.byteLength(JSON.stringify(value));
    } catch {
      return 0;
    }
  }
  return 0;
}

function entrySize(value) {
  return (
    byteLength(value.html) +
    byteLength(value.rscData) +
    byteLength(value.segmentData) +
    byteLength(value.pageData) +
    byteLength(value.headers) +
    256
  );
}

function tagsOf(value, ctx) {
  const tags = new Set();
  if (ctx && Array.isArray(ctx.tags)) {
    for (const tag of ctx.tags) tags.add(String(tag));
  }
  const header =
    value && value.headers && value.headers[NEXT_CACHE_TAGS_HEADER];
  if (header) {
    for (const tag of String(header).split(",")) {
      if (tag) tags.add(tag);
    }
  }
  return tags;
}

const lastGood = {
  entries: new Map(),
  bytes: 0,
  paths: new Map(),
};

function lastGoodKey(key) {
  return `${process.env.AMPLIFY_DEPLOYMENT_ID || ""}\u0000${key}`;
}

function forgetLastGood(storeKey) {
  const entry = lastGood.entries.get(storeKey);
  if (!entry) return;
  lastGood.entries.delete(storeKey);
  lastGood.bytes -= entry.size;
  if (entry.path !== undefined) {
    const count = (lastGood.paths.get(entry.path) || 1) - 1;
    if (count > 0) lastGood.paths.set(entry.path, count);
    else lastGood.paths.delete(entry.path);
  }
}

function rememberLastGood(key, data, ctx) {
  if (!data || !ISR_FALLBACK_KINDS.has(data.kind)) return;
  const cacheControl = ctx && ctx.cacheControl;
  const revalidate = cacheControl ? cacheControl.revalidate : undefined;
  if (typeof revalidate !== "number" || revalidate <= 0) return;
  if (data.kind === "APP_PAGE" && typeof data.postponed === "string") return;
  const header = fallbackHeaderName();
  if (header && data.headers && data.headers[header] !== undefined) return;
  const storeKey = lastGoodKey(key);
  forgetLastGood(storeKey);
  const path_ = pagePathFromKey(key);
  // A real render of the page succeeded: render it again from now on.
  if (path_ !== undefined) failureWindows.delete(path_);
  const size = entrySize(data);
  const maxBytes = lastGoodMaxBytes();
  if (size > maxBytes) return;
  lastGood.entries.set(storeKey, {
    value: data,
    cacheControl: {
      revalidate,
      expire:
        typeof cacheControl.expire === "number"
          ? cacheControl.expire
          : undefined,
    },
    tags: tagsOf(data, ctx),
    size,
    path: path_,
  });
  lastGood.bytes += size;
  if (path_ !== undefined) {
    lastGood.paths.set(path_, (lastGood.paths.get(path_) || 0) + 1);
  }
  for (const oldest of lastGood.entries.keys()) {
    if (lastGood.bytes <= maxBytes) break;
    forgetLastGood(oldest);
  }
}

function recallLastGood(key) {
  const storeKey = lastGoodKey(key);
  const entry = lastGood.entries.get(storeKey);
  if (!entry) return undefined;
  // Refresh recency.
  lastGood.entries.delete(storeKey);
  lastGood.entries.set(storeKey, entry);
  return entry;
}

function evictLastGoodByTags(tags) {
  const wanted = new Set(
    (Array.isArray(tags) ? tags : [tags])
      .filter((tag) => tag !== null && tag !== undefined)
      .flatMap((tag) => String(tag).split(","))
      .filter(Boolean),
  );
  if (wanted.size === 0) return 0;
  let evicted = 0;
  for (const [storeKey, entry] of [...lastGood.entries]) {
    for (const tag of entry.tags) {
      if (wanted.has(tag)) {
        forgetLastGood(storeKey);
        evicted++;
        break;
      }
    }
  }
  return evicted;
}

// One warning per route per minute: a page that fails on every render must
// stay visible in the logs, without one line per request.
const FALLBACK_WARN_INTERVAL_MS = 60_000;
const fallbackWarnedAt = new Map();

function warnFallback(path_, source) {
  const now = Date.now();
  const last = fallbackWarnedAt.get(path_);
  if (last !== undefined && now - last < FALLBACK_WARN_INTERVAL_MS) return;
  if (fallbackWarnedAt.size > 1000) fallbackWarnedAt.clear();
  fallbackWarnedAt.set(path_, now);
  console.warn(
    `${LOG_PREFIX} ISR render of ${path_} failed; serving the ${source === "build" ? "build-time prerender" : "last successful render"} instead`,
  );
}

function readMeta(serverDistDir, key) {
  return fs.promises
    .readFile(appPagePath(serverDistDir, key, NEXT_META_SUFFIX), "utf8")
    .then(JSON.parse)
    .catch(() => undefined);
}

/**
 * The key whose files hold the build output for `key`. A scoped route-cache
 * key is stored under `route-cache/` by an adapter build, but a standalone
 * build of Next 16.4+ still writes the page under `app/<page>` and asks for
 * the scoped key. Like Next's own file-system cache, the legacy file is used
 * only when its `.meta` names this exact scoped key as its owner, so another
 * route's page is never served.
 */
async function buildOutputKey(serverDistDir, key) {
  if (!key.startsWith(ROUTE_CACHE_PREFIX)) return key;
  const scopedHtml = appPagePath(serverDistDir, key, ".html");
  const exists = await fs.promises
    .access(scopedHtml)
    .then(() => true)
    .catch(() => false);
  if (exists) return key;
  const marker = key.indexOf("/$/");
  if (marker === -1) return undefined;
  const legacyKey = key.slice(marker + 2);
  const meta = await readMeta(serverDistDir, legacyKey);
  if (!meta || !meta.routeCache || meta.routeCache.key !== key)
    return undefined;
  if (meta.routeCache.isFallback) return undefined;
  return legacyKey === "/index" ? "/" : legacyKey;
}

/**
 * The incremental-cache entry served in place of a failed ISR render, or
 * undefined. It is returned fresh (no background regeneration on top of the
 * failed one) with the clamped lifetime, carries the same purge tags a
 * rendered response would, and names its source in the fallback header.
 */
async function isrFallbackEntry(serverDistDir, key, ctx) {
  const path_ = pagePathFromKey(key);
  let value;
  let cacheControl;
  let source;
  const remembered = recallLastGood(key);
  if (remembered) {
    value = remembered.value;
    cacheControl = fallbackCacheControl(
      remembered.cacheControl.revalidate,
      remembered.cacheControl.expire,
    );
    source = "last-good";
  } else if (ctx.kind === "APP_PAGE" && path_ !== undefined) {
    const route = loadFallbackRoutes(serverDistDir).get(path_);
    if (!route || !route.isAppPage) return undefined;
    const readKey = await buildOutputKey(serverDistDir, key);
    if (readKey === undefined) return undefined;
    const entry = await readPrerenderedAppPage(serverDistDir, readKey, {
      ...ctx,
      isFallback: false,
    });
    if (!entry || typeof entry.value.postponed === "string") return undefined;
    const meta = await readMeta(serverDistDir, readKey);
    const buildTags =
      meta && meta.headers ? meta.headers[NEXT_CACHE_TAGS_HEADER] : undefined;
    value = { ...entry.value, headers: { ...(entry.value.headers || {}) } };
    if (buildTags) {
      const sanitized = prepareCacheTagsForPurge(buildTags);
      if (sanitized.length > 0) {
        value.headers[AMPLIFY_CACHE_TAGS_HEADER] = sanitized.join(",");
      }
    }
    cacheControl = fallbackCacheControl(route.revalidate, route.expire);
    source = "build";
  } else {
    return undefined;
  }
  value = { ...value, headers: { ...(value.headers || {}) } };
  const header = fallbackHeaderName();
  if (header) value.headers[header] = source;
  warnFallback(path_ === undefined ? key : path_, source);
  return { lastModified: Date.now(), value, cacheControl };
}

/**
 * Whether the server wrapper should re-run a failed render of `pathname`
 * (the concrete page path Next matched) with the fallback flag: only when a
 * fallback for it can exist on this instance.
 */
function canFallback(kind, pathname) {
  if (typeof pathname !== "string") return false;
  if (lastGood.paths.has(pathname)) return true;
  if (kind !== "APP_PAGE") return false;
  const route = loadFallbackRoutes(lastServerDistDir).get(pathname);
  return Boolean(route && route.isAppPage);
}

/**
 * Pages whose render just failed on this instance, with when their fallback
 * window ends. Next serves a failed regeneration's previous value for 3 to
 * 30 s before rendering again (retainPreviousCacheEntry); this does the same
 * with the fallback entry. The window is needed, not only the per-request
 * flag, because Next coalesces concurrent renders of a key and can run the
 * shared lookup in another request's async context, where the flag is unset.
 * A successful render of the page or any revalidateTag closes it.
 */
const MAX_FAILURE_WINDOWS = 10000;
const failureWindows = new Map();

function fallbackWindowSeconds(kind, pathname) {
  for (const entry of lastGood.entries.values()) {
    if (entry.path === pathname) {
      return fallbackCacheControl(entry.cacheControl.revalidate).revalidate;
    }
  }
  const route =
    kind === "APP_PAGE"
      ? loadFallbackRoutes(lastServerDistDir).get(pathname)
      : undefined;
  return fallbackCacheControl(route ? route.revalidate : 0).revalidate;
}

function markFailed(kind, pathname) {
  if (typeof pathname !== "string") return;
  if (failureWindows.size >= MAX_FAILURE_WINDOWS) {
    const now = Date.now();
    for (const [path_, until] of failureWindows) {
      if (until <= now) failureWindows.delete(path_);
    }
    if (failureWindows.size >= MAX_FAILURE_WINDOWS) failureWindows.clear();
  }
  failureWindows.set(
    pathname,
    Date.now() + fallbackWindowSeconds(kind, pathname) * 1000,
  );
}

function inFailureWindow(key) {
  if (failureWindows.size === 0) return false;
  const path_ = pagePathFromKey(key);
  if (path_ === undefined) return false;
  const until = failureWindows.get(path_);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    failureWindows.delete(path_);
    return false;
  }
  return true;
}

globalThis[ISR_FALLBACK_GLOBAL] = {
  storage: isrFallbackStorage(),
  canFallback,
  markFailed,
};

class CacheHandler {
  constructor(options) {
    this.instanceId = ++invocationSeq;
    if (options && options.serverDistDir) {
      lastServerDistDir = options.serverDistDir;
    }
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
    if (
      ctx &&
      ISR_FALLBACK_KINDS.has(ctx.kind) &&
      (isFallbackRequest() || inFailureWindow(key))
    ) {
      try {
        const fallback = await isrFallbackEntry(this._serverDistDir, key, ctx);
        // Tell the wrapper this request looked and found nothing, so it stops
        // re-running the request.
        const store = isrFallbackStorage().getStore();
        if (store) store.fallbackMissed = !fallback;
        if (fallback) {
          debug("get() ← ISR fallback", { id, key });
          return fallback;
        }
      } catch (err) {
        debug("get() ISR fallback failed", {
          id,
          key,
          error: err && err.message,
        });
      }
    }
    // Serve only build-only PPR shells (template params are unknowable at
    // runtime: CLIENT_HOOK_DYNAMIC); concrete keys miss so Next renders them
    // per request.
    if (
      ctx &&
      ctx.kind === "APP_PAGE" &&
      ctx.isRoutePPREnabled &&
      (ctx.isFallback || hasUnresolvedParamSegment(key))
    ) {
      const entry = await readPrerenderedAppPage(this._serverDistDir, key, ctx);
      if (entry) {
        debug("get() ← build-time PPR shell", {
          id,
          key,
          isFallback: Boolean(ctx && ctx.isFallback),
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
      this._stampAndEmitTags(id, key, data, ctx);
    } catch (err) {
      debug("set() failed", { id, key, error: err && err.message });
      console.warn(`${LOG_PREFIX} set() failed:`, err);
    }
    try {
      rememberLastGood(key, data, ctx);
    } catch (err) {
      debug("set() last-good store failed", {
        id,
        key,
        error: err && err.message,
      });
    }
  }

  _stampAndEmitTags(id, key, data, ctx) {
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
  }

  async revalidateTag(tags, durations) {
    const id = ++invocationSeq;
    debug("revalidateTag() →", { id, tags, durations });
    // Never serve an instance-local copy the app has invalidated, whatever
    // happens to the edge purge below.
    try {
      evictLastGoodByTags(tags);
      failureWindows.clear();
    } catch (err) {
      debug("revalidateTag() last-good eviction failed", {
        id,
        error: err && err.message,
      });
    }
    const identity = resolveDeploymentIdentity();
    if (!identity) {
      debug("revalidateTag() ← skip (missing env vars)", {
        id,
        ...identityEnvPresence(),
      });
      return;
    }

    const apiBaseUrl = resolveApiBaseUrl();
    if (!apiBaseUrl) {
      debug("revalidateTag() ← skip (no API endpoint)", { id });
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
          ...identity,
          CacheTags: cacheTags,
        };
        if (invalidation.expirationPeriod !== null) {
          body.ExpirationPeriodSeconds = invalidation.expirationPeriod;
        }
        await postToDataPlane(
          apiBaseUrl,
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
// Test seam: the module holds state for the life of the process on purpose;
// a test suite needs a known starting point per test.
module.exports._resetForTests = () => {
  prerenderMemo.clear();
  lastGood.entries.clear();
  lastGood.paths.clear();
  lastGood.bytes = 0;
  fallbackRoutesCache.dir = undefined;
  fallbackRoutesCache.routes = undefined;
  fallbackWarnedAt.clear();
  failureWindows.clear();
  lastServerDistDir = undefined;
  missingEnvWarned = false;
  missingUrlWarned = false;
};

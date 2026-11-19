"use strict";

const crypto = require("crypto");
const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

// --- Constants ---

const NEXT_CACHE_TAGS_HEADER = "x-next-cache-tags";
const AMPLIFY_CACHE_TAGS_HEADER = "x-amplify-cache-tags";
const RESET_CACHE_PATH = "/runtime/reset-cache";
// SigV4 signing name for the cache invalidation API.
const SIGNING_SERVICE = "amplifygen3";
const SIGNING_ALGORITHM = "AWS4-HMAC-SHA256";
const DEFAULT_REGION = "us-east-1";
const MAX_TAG_LENGTH = 256;
const MAX_TAG_COUNT = 128;
const REQUEST_TIMEOUT_MS = 5000;
// Allow-set the adapter strips cache tags through, as the complement of the
// canonical downstream cache-tag charset. It mirrors the accept-or-reject
// filters (not rewriters) applied downstream by the edge cache and the
// data-plane request validator, so a tag survives here exactly as far as
// those two accept it.
// The adapter emits the tag raw on both the stamp and the purge. Downstream
// percent-encodes space and `%` symmetrically, so a raw tag yields a
// byte-identical cache key on both sides (no encoding here, that would double-encode).
// Held byte-identical to the copy in pages-cache-tag.ts by the drift guard in
// test/pages-cache-tag.test.ts.
const TAG_DISALLOW_PATTERN = /[^ %a-zA-Z0-9_.:=~/+@!$&()*-]/g;

// Brackets are outside TAG_DISALLOW_PATTERN's allowed set but appear in every
// Next.js dynamic-route template tag (`[city]`, `[...slug]`, `[[...slug]]`), so
// they are percent-encoded rather than dropped. Applied in the single function
// that serves BOTH the stamp and the purge, so both sides encode identically.
// Kept byte-identical to the copy in the Next.js adapter's
// amplify-cache-handler.cjs and pages-cache-tag.ts.
const TAG_BRACKET_PATTERN = /[[\]]/g;
const TAG_BRACKET_ENCODINGS = { "[": "%5B", "]": "%5D" };

function encodeTagBrackets(tag) {
  return String(tag).replace(
    TAG_BRACKET_PATTERN,
    (char) => TAG_BRACKET_ENCODINGS[char],
  );
}
const HEADER_CONTENT_TYPE = "content-type";
const HEADER_HOST = "host";
const HEADER_AMZ_DATE = "x-amz-date";
const HEADER_AMZ_SECURITY_TOKEN = "x-amz-security-token";

let missingUrlWarned = false;
let missingEnvWarned = false;

const LOG_PREFIX = "[isr-cache-handler]";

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

// --- SigV4 signing (workaround until AWS SDK is available in the runtime bundle) ---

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

// --- Tag sanitization ---

function prepareCacheTagsForPurge(rawTags) {
  if (rawTags === null || rawTags === undefined) {
    return [];
  }

  const sources = Array.isArray(rawTags) ? rawTags : [rawTags];
  const tags = [];
  for (const source of sources) {
    if (source === null || source === undefined) continue;
    for (const part of String(source).split(",")) {
      tags.push(part);
    }
  }

  const seen = new Set();
  const result = [];

  for (const rawTag of tags) {
    // Percent-encode `[`/`]` first: Next.js dynamic-route template tags carry
    // brackets, which are out of charset, so without this they were dropped
    // whole and template-form revalidatePath could never match.
    const tag = encodeTagBrackets(rawTag);
    // Detect-warn-skip: drop a tag WHOLE if it carries any out-of-charset char.
    // Uses the byte-identical TAG_DISALLOW_PATTERN the stamp uses (sync-checked by
    // the drift guard in test/pages-cache-tag.test.ts), so both sites make the
    // same skip decision and the stamp/purge parity holds.
    const offending = tag.match(TAG_DISALLOW_PATTERN);
    if (offending) {
      const chars = [...new Set(offending)];
      console.warn(
        `[isr-cache-handler] Dropping cache tag ${JSON.stringify(tag)}: disallowed character(s) ${JSON.stringify(chars.join(""))}`,
      );
      continue;
    }
    if (!tag) continue;
    const truncated = tag.slice(0, MAX_TAG_LENGTH);
    if (seen.has(truncated)) continue;
    seen.add(truncated);
    result.push(truncated);
    if (result.length >= MAX_TAG_COUNT) break;
  }

  return result;
}

// --- Hard purge (ResetCache) ---

async function hardPurgeTags(cacheTags) {
  const identity = resolveDeploymentIdentity();
  if (!identity) {
    return;
  }

  const apiBaseUrl = resolveApiBaseUrl();
  if (!apiBaseUrl) {
    return;
  }

  // ResetCache requires at least one tag; sending an empty array is a 400.
  // Next can invoke revalidateTag with no usable tags (empty input, or all
  // dropped by the charset filter), so skip the call when nothing survives —
  // mirroring the length>0 guard the CacheHandler.set() path already applies.
  const preparedTags = prepareCacheTagsForPurge(cacheTags);
  if (preparedTags.length === 0) {
    return;
  }

  const body = {
    ...identity,
    CacheTags: preparedTags,
  };

  const endpoint = new URL(`${apiBaseUrl}${RESET_CACHE_PATH}`);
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
            reject(
              new Error(
                `ResetCache API returned ${res.statusCode}: ${responseBody}`,
              ),
            );
          } else {
            resolve();
          }
        });
      },
    );
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error("ResetCache API request timed out"));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// --- Cache Handler ---

class CacheHandler {
  constructor(options) {
    this._configuredExpireSeconds = loadConfiguredExpireSeconds(
      options && options.serverDistDir,
    );
  }

  async get(_key, _ctx) {
    return null;
  }

  async set(_key, data, ctx) {
    try {
      ensureRouteHandlerStaleWhileRevalidate(
        data,
        ctx,
        this._configuredExpireSeconds,
      );
      if (!data || !data.headers || !data.headers[NEXT_CACHE_TAGS_HEADER]) {
        return;
      }
      const sanitized = prepareCacheTagsForPurge(
        data.headers[NEXT_CACHE_TAGS_HEADER],
      );
      if (sanitized.length > 0) {
        data.headers[AMPLIFY_CACHE_TAGS_HEADER] = sanitized.join(",");
      }
    } catch (err) {
      console.warn("[isr-cache-handler] set() failed:", err);
    }
  }

  async revalidateTag(tags) {
    try {
      await hardPurgeTags(tags);
    } catch (err) {
      console.error("[isr-cache-handler] revalidateTag() failed:", err);
    }
  }

  resetRequestCache() {}
}

// Expose the data-plane purge closure for the Pages Router on-demand purge
// wrapper (runtime/pages-on-demand-purge.ts), which is injected into server.js
// and runs in this same process. No loadPreviewModeId here: unlike the native
// adapter, this handler carries no preview-mode manifest code.
globalThis.__amplifyPurge = { hardPurgeTags };

module.exports = CacheHandler;

// Test seam: the warn-once flags hold for the life of the process on purpose;
// a test suite needs a known starting point per test.
module.exports._resetForTests = () => {
  missingEnvWarned = false;
  missingUrlWarned = false;
};

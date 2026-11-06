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
// SigV4 signing name for the cache invalidation API. AMPLIFY_DP_SIGNING_SERVICE
// overrides the default when the service is exposed under a different name.
const SIGNING_SERVICE = process.env.AMPLIFY_DP_SIGNING_SERVICE || "amplifygen3";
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

/**
 * Regional cache invalidation API endpoint. The prod stage uses the bare
 * service subdomain; any other stage is appended as a suffix.
 * Kept byte-identical to the copy in the Next.js adapter's
 * amplify-cache-handler.cjs (sync-checked by the drift guard in the
 * Next.js adapter's test/amplify-cache-handler.test.ts).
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
 * skip the purge, warned once) only when no region is available either.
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
        "[isr-cache-handler] AMPLIFY_DP_BASE_URL is not set and no region is available (AMPLIFY_DP_REGION/AWS_REGION), skipping cache purge",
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
  const projectName = process.env.AMPLIFY_PROJECT_NAME;
  const environmentName = process.env.AMPLIFY_ENVIRONMENT_NAME;
  const deploymentId = process.env.AMPLIFY_CP_DEPLOYMENT_ID;

  if (!projectName || !environmentName || !deploymentId) {
    if (!missingEnvWarned) {
      console.warn(
        "[isr-cache-handler] Missing env vars (AMPLIFY_PROJECT_NAME, AMPLIFY_ENVIRONMENT_NAME, AMPLIFY_CP_DEPLOYMENT_ID), skipping cache purge",
      );
      missingEnvWarned = true;
    }
    return;
  }

  const dpBaseUrl = resolveDpBaseUrl();
  if (!dpBaseUrl) {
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
    AppName: projectName,
    EnvironmentName: environmentName,
    DeploymentId: deploymentId,
    CacheTags: preparedTags,
  };

  const endpoint = new URL(`${dpBaseUrl}${RESET_CACHE_PATH}`);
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

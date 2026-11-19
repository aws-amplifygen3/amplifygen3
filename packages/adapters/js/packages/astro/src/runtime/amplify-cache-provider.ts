import crypto from "node:crypto";
import https from "node:https";
import http from "node:http";

export const MAX_TAG_COUNT = 128;
export const MAX_TAG_LENGTH = 256;

export const AMPLIFY_CACHE_TAGS_HEADER = "x-amplify-cache-tags";

export const RESET_CACHE_PATH = "/runtime/reset-cache";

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
// carrying any such char is dropped WHOLE (detect-warn-skip), not stripped of
// the offending chars: stripping would mangle distinct tags (e.g. "blog#v2"
// -> "blogv2") and risk colliding two tags onto one cache key. Byte-identical char
// class to the Next.js and OpenNext adapters' TAG_DISALLOW_PATTERN so all
// adapters make the same skip decision. The trailing "-" is a literal hyphen.
const TAG_DISALLOW_PATTERN = /[^ %a-zA-Z0-9_.:=~/+@!$&()*-]/g;

// Brackets sit outside TAG_DISALLOW_PATTERN's allowed set, so they are
// percent-encoded rather than dropped. Astro never generates bracketed tags
// itself (its path tag is built from a concrete request pathname, not a route
// template), so unlike the Next.js adapters this is not fixing a
// self-inflicted drop — it exists so a customer tag such as `product[123]`
// works instead of being silently discarded, and so the charset really is
// byte-identical across adapters. Encoding here is safe because sanitizeTags is
// the single choke point for BOTH the stamp and the purge, so both sides encode
// identically; `%` is in the charset, and the edge cache and data plane each
// apply the same `%`->`%25` escape on their own side, so the encoded tag
// round-trips to a byte-identical cache key.
const TAG_BRACKET_PATTERN = /[[\]]/g;
const TAG_BRACKET_ENCODINGS: Record<string, string> = {
  "[": "%5B",
  "]": "%5D",
};

function encodeTagBrackets(tag: string): string {
  return tag.replace(
    TAG_BRACKET_PATTERN,
    (char) => TAG_BRACKET_ENCODINGS[char] ?? char,
  );
}

const LOG_PREFIX = "[amplify-cache-provider]";

const DEBUG_ENABLED = process.env.AMPLIFY_CACHE_DEBUG === "true";

// Ensure each warning class is logged at most once per process.
let missingEnvWarned = false;
let missingUrlWarned = false;

// sanitizeTags runs on the setHeaders hot path (every cached render), so
// dropped-tag warnings are deduplicated: one warning per distinct tag per
// process, bounded so a stream of unique invalid tags cannot grow memory.
const WARNED_TAGS_CAP = 100;
const warnedTags = new Set<string>();
let warnedTagsCapReached = false;

/**
 * Production cache invalidation API endpoint for a region. Non-production
 * stages use a different host; the platform injects it as AMPLIFY_API_ENDPOINT
 * there, so this function is only reached when no override is set.
 * Semantically identical to buildApiEndpoint in the Next.js and OpenNext
 * adapters (those two are byte-synced by a drift guard; this copy is typed).
 */
function buildApiEndpoint(region: string): string {
  return `https://amplifygen3.${region}.api.aws`;
}

/**
 * Region of the cache invalidation API. The compute runs in the app's region,
 * so Lambda's AWS_REGION is the region to call; it is absent only in local
 * runs outside Lambda.
 */
function resolveRegion(): string | null {
  return process.env.AWS_REGION || null;
}

/**
 * Resolves the cache invalidation API base URL. An explicit AMPLIFY_API_ENDPOINT
 * (injected by the platform only on non-production stages) always wins; when
 * absent the standard regional endpoint is built from the resolved region.
 * Fails closed (callers skip invalidation, warned once) only when
 * no region is available either.
 */
function resolveApiBaseUrl(): string | null {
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

interface DeploymentIdentity {
  AppName: string;
  EnvironmentName: string;
  DeploymentId: string;
}

/**
 * Deployment identity carried in every cache invalidation request body. Read
 * from the platform-injected AMPLIFY_APP_NAME / AMPLIFY_ENVIRONMENT_NAME /
 * AMPLIFY_DEPLOYMENT_ID. Returns null (warning once) when any field is
 * missing.
 */
function resolveDeploymentIdentity(): DeploymentIdentity | null {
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

function identityEnvPresence(): Record<string, boolean> {
  return {
    AMPLIFY_APP_NAME: Boolean(process.env.AMPLIFY_APP_NAME),
    AMPLIFY_ENVIRONMENT_NAME: Boolean(process.env.AMPLIFY_ENVIRONMENT_NAME),
    AMPLIFY_DEPLOYMENT_ID: Boolean(process.env.AMPLIFY_DEPLOYMENT_ID),
  };
}

function warnDroppedTag(candidate: string, reason: string): void {
  if (warnedTags.has(candidate)) {
    return;
  }
  if (warnedTags.size >= WARNED_TAGS_CAP) {
    if (!warnedTagsCapReached) {
      warnedTagsCapReached = true;
      console.warn(
        `${LOG_PREFIX} More than ${WARNED_TAGS_CAP} distinct invalid cache tags seen; suppressing further dropped-tag warnings`,
      );
    }
    return;
  }
  warnedTags.add(candidate);
  console.warn(
    `${LOG_PREFIX} Dropping cache tag ${JSON.stringify(candidate)}: ${reason}`,
  );
}

function debug(...args: unknown[]): void {
  if (!DEBUG_ENABLED) {
    return;
  }
  console.log(LOG_PREFIX, new Date().toISOString(), ...args);
}

export interface CacheOptions {
  maxAge?: number;
  swr?: number;
  tags?: string[];
  lastModified?: Date;
  etag?: string;
}

export interface InvalidateOptions {
  path?: string;
  tags?: string | string[];
}

export interface CacheProvider {
  name: string;
  setHeaders(options: CacheOptions, request: Request): Headers;
  invalidate(options: InvalidateOptions): void | Promise<void>;
}

export interface AmplifyCacheProviderRuntimeConfig {
  /** Optional override of the cache invalidation API base URL. */
  apiEndpoint?: string;
}

export function sanitizeTags(
  rawTags: string | string[] | null | undefined,
): string[] {
  if (rawTags === null || rawTags === undefined) {
    return [];
  }

  const sources = Array.isArray(rawTags) ? rawTags : [rawTags];
  const candidates: string[] = [];
  for (const source of sources) {
    if (source === null || source === undefined) {
      continue;
    }
    for (const candidate of String(source).split(",")) {
      candidates.push(candidate);
    }
  }

  const seen = new Set<string>();
  const result: string[] = [];

  for (const rawCandidate of candidates) {
    if (!rawCandidate) {
      continue;
    }
    // Percent-encode `[`/`]` before the charset check so a bracketed customer
    // tag survives instead of being dropped whole. Applied on both the stamp
    // and the purge (this function serves both), so the two stay in lockstep.
    const candidate = encodeTagBrackets(rawCandidate);
    // Drop the whole tag when it carries a disallowed character (matching the
    // Next.js and OpenNext adapters). Stripping instead would risk colliding
    // two distinct tags onto one cache key.
    const offending = candidate.match(TAG_DISALLOW_PATTERN);
    if (offending) {
      const chars = [...new Set(offending)];
      warnDroppedTag(
        candidate,
        `disallowed character(s) ${JSON.stringify(chars.join(""))}`,
      );
      continue;
    }
    const truncated = candidate.slice(0, MAX_TAG_LENGTH);
    // Tags are stamped into an HTTP header, and header values are
    // whitespace-trimmed at the edges in transport (and by the WHATWG Headers
    // class). A tag with leading/trailing whitespace could purge but never
    // stamp faithfully, so drop it rather than silently altering it.
    if (truncated !== truncated.trim()) {
      warnDroppedTag(
        candidate,
        "leading/trailing whitespace does not survive HTTP header transport",
      );
      continue;
    }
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

// Header the edge cache reads for freshness and stale-while-revalidate.
const CACHE_CONTROL_HEADER = "Cache-Control";
const LAST_MODIFIED_HEADER = "Last-Modified";
const ETAG_HEADER = "ETag";

// Prefix Astro's pathTag() applies (`astro-path:{path}`). The edge cache is a
// tag-based cache with no native "purge by path" primitive, so every cached
// response is also tagged with its path here; invalidate({ path }) then purges
// by recomputing the same tag. Without this, path-based invalidation would
// have no tag to match and would silently no-op. This mirrors how the
// first-party Netlify/Vercel providers implement path invalidation on
// tag-only platforms.
const PATH_TAG_PREFIX = "astro-path:";

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Mirrors Astro's `normalizeTags` (`astro/cache/provider-utils`): flattens a
 * tag value into a string array. Inlined because that module is only available
 * in the Astro 7 runtime that bundles this provider, keeping the provider a
 * self-contained, runtime-agnostic module.
 */
function normalizeTags(tags: string | string[] | undefined | null): string[] {
  if (tags === undefined || tags === null) {
    return [];
  }
  return Array.isArray(tags) ? tags.slice() : [tags];
}

/**
 * Mirrors Astro's `pathTag` (`astro/cache/provider-utils`): produces the
 * `astro-path:{path}` tag used to support path-based invalidation through tag
 * tracking.
 */
function pathTag(path: string): string {
  return `${PATH_TAG_PREFIX}${path}`;
}

/**
 * Mirrors the freshness portion of Astro's `buildCacheControlDirectives`, but
 * emits the `s-maxage` form the edge cache consumes (rather than `max-age`) and
 * passes `maxAge` / `swr` through verbatim — no one-year remainder and no TTL
 * cap (deliberate divergence from the Nuxt adapter). Returns `undefined` when
 * neither directive is present.
 */
function buildCacheControlDirective(options: CacheOptions): string | undefined {
  const directives: string[] = [];
  if (isNonNegativeInteger(options.maxAge)) {
    directives.push(`s-maxage=${options.maxAge}`);
  }
  if (isNonNegativeInteger(options.swr)) {
    directives.push(`stale-while-revalidate=${options.swr}`);
  }
  return directives.length > 0 ? directives.join(", ") : undefined;
}

/**
 * Mirrors Astro's `setConditionalHeaders`: sets `Last-Modified` / `ETag` on the
 * supplied Headers from the corresponding Cache_Options values when present.
 */
function setConditionalHeaders(headers: Headers, options: CacheOptions): void {
  if (options.lastModified !== undefined && options.lastModified !== null) {
    const lastModified =
      options.lastModified instanceof Date
        ? options.lastModified.toUTCString()
        : String(options.lastModified);
    headers.set(LAST_MODIFIED_HEADER, lastModified);
  }
  if (options.etag !== undefined && options.etag !== null) {
    headers.set(ETAG_HEADER, options.etag);
  }
}

function hmac(key: crypto.BinaryLike | crypto.KeyObject, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function sha256(data: string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function getSigningKey(
  secretKey: string,
  date: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmac(`AWS4${secretKey}`, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

function signRequest(
  method: string,
  url: string,
  headers: Record<string, string>,
  body: string,
  region: string,
  service: string,
): Record<string, string> {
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

  const headerMap: Record<string, string> = {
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

  const result: Record<string, string> = {
    ...headers,
    [HEADER_AMZ_DATE]: amzDate,
    Authorization: authHeader,
  };
  if (sessionToken) result[HEADER_AMZ_SECURITY_TOKEN] = sessionToken;

  return result;
}

/**
 * POSTs a JSON body to an Amplify data-plane endpoint, signing with SigV4 when AWS
 * credentials are present. Resolves on a < 400 response; rejects on transport
 * errors, timeouts, or status >= 400. Callers are expected to swallow rejection
 * so cache invalidation never throws into Astro.
 */
async function postToDataPlane(
  apiBaseUrl: string,
  apiPath: string,
  body: unknown,
  apiName: string,
): Promise<void> {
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

  const baseHeaders: Record<string, string> = {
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

  await new Promise<void>((resolve, reject) => {
    const req = mod.request(
      endpoint,
      { method: "POST", headers: signedHeaders },
      (res) => {
        let responseBody = "";
        res.on("data", (chunk) => {
          responseBody += chunk;
        });
        res.on("end", () => {
          const statusCode = res.statusCode ?? 0;
          if (statusCode >= 400) {
            debug("data-plane response failed", {
              api: apiName,
              status: statusCode,
              ms: Date.now() - startedAt,
              body: responseBody.slice(0, 500),
            });
            reject(
              new Error(`${apiName} returned ${statusCode}: ${responseBody}`),
            );
          } else {
            debug("data-plane response ok", {
              api: apiName,
              status: statusCode,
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
    req.on("error", (err: Error) => {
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

export default function amplifyCacheProvider(
  config: AmplifyCacheProviderRuntimeConfig,
): CacheProvider {
  return {
    name: "amplify-cache-provider",
    setHeaders(options: CacheOptions, request: Request): Headers {
      const headers = new Headers();

      const cacheControl = buildCacheControlDirective(options);
      if (cacheControl !== undefined) {
        headers.set(CACHE_CONTROL_HEADER, cacheControl);
      }

      setConditionalHeaders(headers, options);

      const path = new URL(request.url).pathname;
      const tags = sanitizeTags([
        ...normalizeTags(options.tags),
        pathTag(path),
      ]);
      if (tags.length > 0) {
        headers.set(AMPLIFY_CACHE_TAGS_HEADER, tags.join(","));
      }

      debug("setHeaders ← emitted", {
        path,
        cacheControl,
        tags,
      });

      return headers;
    },
    invalidate(options: InvalidateOptions): void | Promise<void> {
      return runInvalidate(config, options);
    },
  };
}

async function runInvalidate(
  config: AmplifyCacheProviderRuntimeConfig,
  options: InvalidateOptions,
): Promise<void> {
  const identity = resolveDeploymentIdentity();
  if (!identity) {
    debug("invalidate() ← skip (missing env vars)", identityEnvPresence());
    return;
  }

  const hasTags = options.tags !== undefined && options.tags !== null;
  const hasPath = typeof options.path === "string" && options.path.length > 0;

  if (!hasTags && !hasPath) {
    debug("invalidate() ← skip (neither tags nor path present)");
    return;
  }

  // Adapter-config override wins, then the platform-injected env var, then
  // the constructed standard regional endpoint (see resolveApiBaseUrl).
  const apiBaseUrl = config?.apiEndpoint ?? resolveApiBaseUrl();
  if (!apiBaseUrl) {
    return;
  }

  // Both dimensions map to a single hard ResetCache call: the request path is
  // folded into the tag list as astro-path:{path} and purged alongside the
  // caller's tags. This mirrors the first-party @astrojs/netlify provider,
  // which routes both cache.invalidate({ tags }) and cache.invalidate({ path })
  // through one purgeCache({ tags }) call (hard eviction) via Astro's
  // collectInvalidationTags() utility.
  const cacheTags = sanitizeTags([
    ...normalizeTags(options.tags),
    ...(hasPath ? [pathTag(options.path as string)] : []),
  ]);

  if (cacheTags.length === 0) {
    debug("invalidate() ← skip (no tags after sanitize)", {
      tags: options.tags,
      path: options.path,
    });
    return;
  }

  try {
    await postToDataPlane(
      apiBaseUrl,
      RESET_CACHE_PATH,
      { ...identity, CacheTags: cacheTags },
      "ResetCache API",
    );
  } catch (err) {
    console.error(`${LOG_PREFIX} invalidate() ResetCache failed:`, err);
  }
}

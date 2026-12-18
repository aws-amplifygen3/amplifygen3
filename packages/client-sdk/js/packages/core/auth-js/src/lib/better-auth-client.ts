import { createAuthClient as createBetterAuthClient } from 'better-auth/client'
import { jwtClient } from 'better-auth/client/plugins'

import { DEFAULT_HEADERS } from './constants'
import type { ErrorCode } from './error-codes'
import { AuthError } from './errors'
import { noResponseError } from './errors'
import { isHtmlResponse } from './proxy-error-page'
import { proxyErrorPage } from './proxy-error-page'
import { isRequest } from './sigv4'

type Fetch = typeof fetch

/**
 * The backend's BetterAuth `basePath`, mirroring `basePath: "/auth"` in the auth
 * server's option builder. Passed to the upstream client so a caller who hands us
 * a bare origin lands on `<origin>/auth` rather than better-auth's own
 * `/api/auth` default.
 */
export const AUTH_BASE_PATH = '/auth'

/** The `{ data, error }` envelope every upstream better-auth call resolves to. */
export interface BetterAuthResult<T = unknown> {
  data: T | null
  error: {
    status?: number
    statusText?: string
    message?: string
    code?: string
    /** Seconds until a 429'd request may be retried (see {@link withRetryAfter}). */
    retryAfter?: number
    /** The response's `x-request-id` (see {@link withRequestId}). */
    requestId?: string
  } | null
}

/** Per-call options accepted by the upstream client's `$fetch`. */
export interface BetterAuthFetchOptions {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  query?: Record<string, unknown>
  /** Handed this call's own `Response`; it replaces none of the client's hooks. */
  onResponse?: (context: { response: Response }) => void
}

/**
 * The slice of the upstream better-auth client this SDK actually calls.
 *
 * Deliberately a hand-written structural type rather than
 * `ReturnType<typeof createAuthClient>`. The inferred type is enormous and reaches
 * into `zod`'s internals, so TypeScript cannot name it portably (TS2742) and it
 * would otherwise be inlined into this package's published `.d.ts` — pulling
 * better-auth's and zod's type graphs into every consumer's typecheck for a
 * surface we use a dozen members of. Narrowing it here keeps `@aws-amplifygen3/auth-js`'s
 * declarations self-contained, which matters because this SDK ships to customers.
 *
 * Everything beyond these members is still reachable through {@link
 * BetterAuthClient.$fetch}, which is how the account and plugin routes are called.
 */
export interface BetterAuthClient {
  /** Upstream's configured fetch: base URL, credentials, parsing, error envelope. */
  $fetch: (path: string, options?: BetterAuthFetchOptions) => Promise<BetterAuthResult>
  /** Upstream's nanostores-backed signal registry. */
  $store: {
    notify: (signal: string) => void
    listen: (signal: string, listener: (value: unknown) => void) => void
    atoms: Record<string, unknown>
  }
  signIn: {
    email: (params: {
      email: string
      password: string
      fetchOptions?: Pick<BetterAuthFetchOptions, 'onResponse'>
    }) => Promise<BetterAuthResult>
  }
  signUp: {
    email: (params: {
      email: string
      password: string
      name: string
      fetchOptions?: Pick<BetterAuthFetchOptions, 'onResponse'>
    }) => Promise<BetterAuthResult>
  }
  getSession: () => Promise<BetterAuthResult>
  signOut: () => Promise<BetterAuthResult>
  /** `GET /auth/token` — the cookie-to-JWT exchange, reached via the path proxy. */
  token: () => Promise<BetterAuthResult>
  /** `GET /auth/jwks` — contributed by the `jwtClient()` plugin. */
  jwks: () => Promise<BetterAuthResult>
}

/**
 * The headers every auth request carries: the SDK defaults with the caller's merged
 * over them. One implementation, so the client's recorded headers and the ones
 * actually sent cannot disagree.
 */
export function resolveAuthHeaders(headers?: Record<string, string>): Record<string, string> {
  return { ...DEFAULT_HEADERS, ...(headers ?? {}) }
}

export interface BetterAuthClientOptions {
  /** Base URL of the auth service, e.g. `https://<backend>/auth`. */
  url: string
  /** Headers merged into every request. */
  headers?: Record<string, string>
  /** `fetch` implementation to use; falls back to the upstream default. */
  fetch?: Fetch
}

/**
 * Builds the upstream [better-auth](https://better-auth.com) client that every
 * auth surface in this SDK issues its requests through.
 *
 * The client is the real npm package, pinned to the exact version the auth
 * server runs, so the request paths, the cookie handling, and the `{ data, error }`
 * envelope come from upstream rather than being re-derived here. Its dynamic path
 * proxy turns a camelCase call chain into a kebab-case path — `signIn.email()` is
 * `POST /sign-in/email`, `token()` is `GET /auth/token` — which is exactly the
 * surface the backend's server mounts.
 *
 * Only `jwtClient()` is registered, matching the one client plugin whose server
 * half the backend always enables. It contributes `jwks()` (`GET /auth/jwks`); the
 * cookie-to-JWT exchange at `GET /auth/token` needs no plugin because the path
 * proxy already reaches it.
 *
 * `credentials: 'include'` comes from upstream and is load-bearing: the backend's
 * session cookie is HTTP-only, so without it a browser attaches nothing and every
 * call looks signed-out.
 */
export function buildBetterAuthClient(options: BetterAuthClientOptions): BetterAuthClient {
  return createBetterAuthClient({
    baseURL: options.url,
    basePath: AUTH_BASE_PATH,
    plugins: [jwtClient()],
    fetchOptions: {
      headers: resolveAuthHeaders(options.headers),
      // The caller's fetch, else the global one (read per call, so a later stub or polyfill is
      // used), wrapped so a request the database refused is re-sent once it can be served, a
      // request with no response is an AuthError, and a proxy's HTML error page, a 429's retry
      // hint and the request id reach the error. Each later wrapper goes outside, so it lands on
      // the JSON body the inner one wrote.
      customFetchImpl: withRequestId(withRetryAfter(withProxyErrorPages(withNetworkFailure(
        withDatabaseRefusalRetry(options.fetch ?? ((input, init) => globalThis.fetch(input, init)))
      )))),
    },
  })
}

/**
 * Converts an upstream result into this SDK's "value or throw" internal contract.
 *
 * This SDK's client methods catch {@link AuthError} and return it as `{ error }`, so
 * a non-2xx has to arrive as a throw for that convention to hold. A transport
 * failure is not mapped here: upstream rethrows the fetch's rejection (better-fetch
 * only converts one to an error object under `catchAllError`, which is unset), and
 * {@link withNetworkFailure} has already made a request with no response an AuthError.
 *
 * A 429 with no code of its own gets `over_request_rate_limit`: BetterAuth's rate limiter
 * answers with a message only, so without this a caller could tell a throttle apart only by
 * `status`.
 */
export function unwrap<T>(result: BetterAuthResult<T>): T | null {
  if (result.error) {
    const { status, statusText, message, code, retryAfter, requestId } = result.error
    throw new AuthError(
      message ?? statusText ?? `Auth request failed with status ${status ?? 'unknown'}`,
      status,
      code ?? (status === 429 ? ('over_request_rate_limit' satisfies ErrorCode) : undefined),
      retryAfter,
      requestId
    )
  }
  return result.data
}

/**
 * Normalizes a value the upstream JSON parser may have revived into a `Date`.
 *
 * better-auth parses response bodies with `parseDates` on, so an ISO-8601 string
 * such as a user's `createdAt` comes back as a `Date` rather than the `string` the
 * public {@link User} type declares. Re-serializing here keeps the SDK's own
 * timestamps strings, which is what callers and the type both promise.
 */
export function asIsoString(value: unknown): string | undefined {
  if (value instanceof Date) {
    return value.toISOString()
  }
  return typeof value === 'string' ? value : undefined
}

/**
 * The {@link asIsoString} counterpart for a whole response body.
 *
 * The upstream reviver revives EVERY ISO-8601-looking string at every depth, not
 * just the timestamps on a user, so any entity the auth server returns arrives
 * with `Date`s in place of the strings its public type declares -- `UserSession`,
 * `UserAccount` and `Passkey` all carry `createdAt` / `updatedAt`. Normalizing the
 * body once, where it is unwrapped, is what keeps that from being a per-method fix
 * that the next endpoint forgets.
 *
 * Deliberately applied to the value the backend hands back rather than by overriding
 * upstream's `jsonParser`: better-auth's own internals (the session atom, the
 * plugins) consume the revived form, so they keep seeing what they expect.
 */
export function normalizeRevivedDates<T>(value: T): T {
  if (value instanceof Date) {
    return value.toISOString() as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeRevivedDates(entry)) as unknown as T
  }
  // Plain objects only: a class instance the parser produced is not ours to rebuild.
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = normalizeRevivedDates(entry)
    }
    return out as unknown as T
  }
  return value
}

// The three HTTP-date wire formats (RFC 9110 section 5.6.7).
const SHORT_DAY = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)'
const LONG_DAY = '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)'
const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)'
const TIME = '\\d{2}:\\d{2}:\\d{2}'
const HTTP_DATE = new RegExp(
  `^(?:${SHORT_DAY}, \\d{2} ${MONTH} \\d{4}|${LONG_DAY}, \\d{2}-${MONTH}-\\d{2}) ${TIME} GMT$`,
  'i'
)
const ASCTIME_DATE = new RegExp(`^${SHORT_DAY} ${MONTH} (?: \\d|\\d{2}) ${TIME} \\d{4}$`, 'i')

/**
 * Seconds from a retry hint: delta-seconds, or an HTTP date (RFC 9110 `Retry-After`). Undefined
 * when absent or unreadable.
 */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) ? seconds : undefined
  }
  const asctime = ASCTIME_DATE.test(trimmed)
  if (!asctime && !HTTP_DATE.test(trimmed)) return undefined
  // asctime omits a zone on the wire, but HTTP dates always denote GMT.
  const at = Date.parse(asctime ? `${trimmed} GMT` : trimmed)
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : undefined
}

/**
 * A `fetch` that copies a 429's retry hint into its JSON body as `retryAfter`, the one place the
 * upstream client's error object (built from the body) can carry it to {@link unwrap}. The
 * backend's auth server (BetterAuth) sends `X-Retry-After`; a standard `Retry-After` is read too.
 * Every other response passes through untouched.
 */
export function withRetryAfter(base: Fetch): Fetch {
  return async (input, init) => {
    const response = await base(input, init)
    if (response.status !== 429) return response
    const seconds = parseRetryAfter(
      response.headers.get('x-retry-after') ?? response.headers.get('retry-after')
    )
    if (seconds === undefined) return response
    let body: Record<string, unknown> = {}
    try {
      const parsed: unknown = await response.clone().json()
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
    } catch {
      // A non-JSON 429 body: keep none of it, the status and hint are what matter.
    }
    return withJsonBody(response, { ...body, retryAfter: seconds })
  }
}

/**
 * The `code` the backend's auth server answers a request with when it could not get a database
 * connection for it: it ran nothing, so the request may be sent again once the database is back.
 * The backend owns these (its auth server's database-refusal codes); a new one is added here too.
 */
export const DATABASE_REFUSAL_CODES: readonly string[] = [
  'DATABASE_UNAVAILABLE',
  'DATABASE_CONNECTION_LIMIT',
]

/**
 * How long, in milliseconds from the first send, {@link withDatabaseRefusalRetry} keeps re-sending
 * a refused request. A database writer restart (a failover, or the restart a new backend's database
 * takes shortly after it is created) refuses requests for 12 to 15 seconds; this covers it with
 * margin. A longer outage is returned to the app, which can tell its user, rather than held open.
 */
export const DATABASE_REFUSAL_RETRY_BUDGET_MS = 30_000

/**
 * The shortest and longest wait between two attempts. A refusal that asks for longer than `max` is
 * returned, not waited out: the database is not coming back in seconds.
 */
const DATABASE_REFUSAL_DELAY_SECONDS = { min: 1, max: 5 }

/** Up to this share of a wait is added at random, so refused clients do not re-send in step. */
const DATABASE_REFUSAL_JITTER = 0.2

/**
 * The most sends {@link withDatabaseRefusalRetry} makes for one request: as many as the budget holds
 * at the shortest wait, plus the first. A backstop for a clock that does not move forward (no
 * monotonic clock, and the wall clock set back), which would otherwise stretch the budget.
 */
const DATABASE_REFUSAL_MAX_SENDS =
  Math.ceil(DATABASE_REFUSAL_RETRY_BUDGET_MS / (DATABASE_REFUSAL_DELAY_SECONDS.min * 1000)) + 1

/** Milliseconds on a monotonic clock where there is one, so a wall-clock change cannot move the budget. */
function monotonicNow(): number {
  return globalThis.performance?.now?.() ?? Date.now()
}

/**
 * A `fetch` that sends a request again while the backend answers that its database refused it: a
 * 503 carrying `Retry-After` and one of {@link DATABASE_REFUSAL_CODES}. A database restart (a
 * failover, or the restart a new backend's database takes shortly after it is created) lasts
 * seconds, and nothing ran, so even a sign-in or sign-up is safe to send again. It waits what
 * `Retry-After` asks (at least {@link DATABASE_REFUSAL_DELAY_SECONDS} `min`, plus up to
 * {@link DATABASE_REFUSAL_JITTER} more), and sends again while the next wait still ends within
 * {@link DATABASE_REFUSAL_RETRY_BUDGET_MS} of the first send, on a monotonic clock, and for at most
 * {@link DATABASE_REFUSAL_MAX_SENDS} sends; once it would not, it returns the last answer unchanged. It returns at once any other response (a 503 from anything else
 * in front of the backend included), a refusal that asks for more than the `max` wait, a request
 * whose body cannot be sent twice (a `Request` input, a stream body), and a request whose signal
 * has aborted; an abort during a wait ends the wait.
 */
export function withDatabaseRefusalRetry(
  base: Fetch,
  sleep: (ms: number, signal?: AbortSignal | null) => Promise<void> = abortableSleep,
  now: () => number = monotonicNow
): Fetch {
  return async (input, init) => {
    if (isRequest(input) || !isReplayableBody(init?.body)) return base(input, init)
    const deadline = now() + DATABASE_REFUSAL_RETRY_BUDGET_MS
    for (let sends = 1; ; sends++) {
      const response = await base(input, init)
      if (init?.signal?.aborted) return response
      const seconds = await databaseRefusalWait(response)
      if (seconds === undefined || seconds > DATABASE_REFUSAL_DELAY_SECONDS.max) return response
      const wait =
        Math.max(seconds, DATABASE_REFUSAL_DELAY_SECONDS.min) *
        1000 *
        (1 + Math.random() * DATABASE_REFUSAL_JITTER)
      if (now() + wait > deadline || sends >= DATABASE_REFUSAL_MAX_SENDS) return response
      // Release the refused answer's connection before the wait.
      await response.body?.cancel().catch(() => undefined)
      await sleep(wait, init?.signal)
    }
  }
}

/** True when `body` can be sent again as it is: absent, or not a one-shot stream. */
function isReplayableBody(body: RequestInit['body'] | undefined): boolean {
  return (
    body == null ||
    typeof body === 'string' ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    (typeof Blob !== 'undefined' && body instanceof Blob) ||
    (typeof FormData !== 'undefined' && body instanceof FormData)
  )
}

/** Wait `ms`, ending the wait early when `signal` aborts (the next send then rejects at once). */
function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** The wait a database refusal asks for, in seconds, or `undefined` when `response` is not one. */
async function databaseRefusalWait(response: Response): Promise<number | undefined> {
  if (response.status !== 503) return undefined
  // A caller's fetch may hand back a Response-like object without headers.
  const seconds = parseRetryAfter(response.headers?.get('retry-after') ?? null)
  if (seconds === undefined) return undefined
  try {
    const body: unknown = await response.clone().json()
    const code = (body as { code?: unknown } | null)?.code
    return typeof code === 'string' && DATABASE_REFUSAL_CODES.includes(code) ? seconds : undefined
  } catch {
    return undefined
  }
}

/**
 * A `fetch` that copies an error response's `x-request-id` into its JSON body as `requestId`, so
 * {@link unwrap} can put it on the {@link AuthError}. A non-JSON body is replaced by
 * `{ requestId }`, which leaves the upstream client's message what it was (the status text). A
 * success, a JSON array, and an error without the header pass through untouched.
 */
export function withRequestId(base: Fetch): Fetch {
  return async (input, init) => {
    const response = await base(input, init)
    // A caller's fetch may hand back a Response-like object without headers.
    const requestId = response.headers?.get('x-request-id')
    if (response.ok || !requestId) return response
    let body: Record<string, unknown> = {}
    try {
      const parsed: unknown = await response.clone().json()
      if (Array.isArray(parsed)) return response
      if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>
    } catch {
      // A non-JSON body: the upstream client takes no message from it either.
    }
    return withJsonBody(response, { ...body, requestId })
  }
}

/**
 * A `fetch` whose request got no response (offline, DNS, CORS, a timeout or abort) rejects with
 * an {@link AuthRetryableFetchError} with status 0 instead of the fetch's own error, its `cause`.
 * So every client method returns it as `{ error }`, as it does an error response, rather than
 * throwing. The test is the rejection's name ({@link noResponseError}), since `fetch` reports a
 * network failure as a plain `TypeError`: a custom fetch's own `TypeError` bug therefore reads as
 * one too. Any other rejection is rethrown unchanged.
 */
export function withNetworkFailure(base: Fetch): Fetch {
  return async (input, init) => {
    try {
      return await base(input, init)
    } catch (err) {
      throw noResponseError(err) ?? err
    }
  }
}

/**
 * A `fetch` that turns an HTML error page from a proxy in front of the backend into the JSON error
 * body the upstream client reads, so {@link unwrap} reports who refused the request rather than
 * the bare status text. A CloudFront firewall block gets code `request_blocked`. Every other
 * response, the auth server's own errors included, passes through untouched (see
 * {@link proxyErrorPage}).
 */
export function withProxyErrorPages(base: Fetch): Fetch {
  return async (input, init) => {
    const response = await base(input, init)
    if (response.ok || !isHtmlResponse(response)) return response
    const page = proxyErrorPage(response, await response.clone().text())
    if (!page) return response
    return withJsonBody(response, {
      message: page.hint ? `${page.message} ${page.hint}` : page.message,
      ...(page.blocked && { code: 'request_blocked' }),
    })
  }
}

/** `response` with its body replaced by `body` as JSON; status and other headers are kept. */
function withJsonBody(response: Response, body: Record<string, unknown>): Response {
  const headers = new Headers(response.headers)
  headers.set('content-type', 'application/json')
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(JSON.stringify(body), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

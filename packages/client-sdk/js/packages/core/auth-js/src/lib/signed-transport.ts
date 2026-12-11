/**
 * This SDK's signed data-plane transport: send a request through the AWS SDK's `@smithy`
 * middleware stack instead of hand-assembling signing + transport.
 *
 * The stack gives us, in one place shared by every signed call site:
 * - **auth** applied by a pluggable {@link BackendAuthScheme} (SigV4 today), re-applied per
 *   attempt so the credential is always fresh;
 * - **retry/backoff** via `StandardRetryStrategy` (token bucket + exponential backoff with
 *   jitter, `Retry-After` honored) -- the net-new capability; the data plane had none;
 * - a **fetch-based send** through the caller's resolved `fetch`, so a custom fetch and its
 *   `init` options are preserved and the bytes sent are exactly the bytes signed.
 *
 * Server-only: every AWS value import is dynamic, so browser (anon/publishable-key) bundles
 * never pull the stack in. The whole stack resolves from `@smithy/core` (already in the version
 * set); no `@smithy/node-http-handler` and no signing-middleware package are needed.
 */
import type { BackendAuthScheme } from './request-auth'
import { methodOf } from './sigv4'
import { queryFromRawSearch } from './sigv4'
import { resolveSignableBody } from './sigv4'
import { urlOf } from './sigv4'

type Fetch = typeof fetch

/**
 * 5xx statuses the data plane returns transiently under load or warm-up: gateway not yet warm,
 * gateway timeout, or a momentarily exhausted PostgREST connection pool.
 */
const TRANSIENT_5XX_STATUS = new Set([502, 503, 504])

/** Methods that are safe to send twice, whatever the server did with the first attempt. */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD'])

/**
 * The statuses on which `Retry-After` is the gateway's marker that the database refused the
 * request, so nothing ran: a 503 (could not connect) and a 504 (timed out waiting for a pooled
 * connection). The gateway never sets it on a 502.
 */
const NOT_COMMITTED_MARKER_STATUS = new Set([503, 504])

/**
 * Whether a backend response may be re-sent, shared by signed and plain-fetch requests.
 * A 429 is a throttle the backend never served, so any method may re-send it. A 502/503/504
 * may have committed upstream, so only GET/HEAD re-send it, unless it is a 503 or 504 carrying
 * `Retry-After`: the gateway's marker for a request that did not commit. A header on a 502
 * comes from another hop and cannot authorize a write retry.
 */
export function isTransientRetryable(
  status: number,
  method: string,
  headers: Pick<Headers, 'get'>
): boolean {
  if (status === 429) return true
  if (!TRANSIENT_5XX_STATUS.has(status)) return false
  return (
    IDEMPOTENT_METHODS.has(method) ||
    (NOT_COMMITTED_MARKER_STATUS.has(status) && headers.get('retry-after') !== null)
  )
}

/**
 * Whether a send that threw before any response (a network error) may be re-sent. A request the
 * caller cancelled never is. Otherwise only a GET/HEAD: the request may already have reached the
 * server.
 */
export function isRetryableSendError(
  error: unknown,
  method: string,
  signal: AbortSignal | null | undefined
): boolean {
  if (signal?.aborted || (error as { name?: unknown } | null)?.name === 'AbortError') return false
  return IDEMPOTENT_METHODS.has(method)
}

/** Options for {@link sendSigned}. */
export interface SendSignedOptions {
  input: RequestInfo | URL
  init?: RequestInit
  /** Headers to send (apikey / trace already applied by the caller). */
  headers: Headers
  /** How the caller credential is applied (SigV4 today). */
  authScheme: BackendAuthScheme
  /** The resolved `fetch` to send through (custom or global). Defaults to global `fetch`. */
  fetch?: Fetch
  /** Standard retry attempt cap (initial try + retries). Default 3. */
  maxAttempts?: number
  /**
   * Custom request handler (a `@smithy` `HttpHandler`), for tests that need to intercept the
   * signed request. When omitted, a fetch adapter over {@link SendSignedOptions.fetch} is used.
   */
  requestHandler?: unknown
}

/** Result of a signed send: the fetch `Response` plus retry telemetry. */
export interface SendSignedResult {
  response: Response
  /** Total attempts the retry strategy made (1 == no retry). */
  attempts: number
}

/** An HttpResponse the middleware carries: status + headers for retry decisions, plus the raw
 * fetch `Response` passed through untouched (so binary/streaming bodies are not mangled). */
interface CarriedResponse {
  statusCode: number
  headers: Record<string, string>
  raw: Response
}

/**
 * `fetch(input, init)` lets a `Request` passed as `input` carry request options (notably its
 * `AbortSignal`) that `init` may override. Because the transport rebuilds the send from the URL
 * string + `init`, those `Request` fields would be dropped; forward them as the base so behavior
 * matches `fetch(request)` -- e.g. a `Request`-carried abort signal still cancels the send. `init`
 * (and the method/headers/body the transport sets) win over these, matching fetch precedence.
 */
function forwardedRequestInit(input: RequestInfo | URL, init: RequestInit | undefined): RequestInit {
  const base: RequestInit = {}
  if (typeof Request !== 'undefined' && input instanceof Request) {
    base.signal = input.signal
    base.credentials = input.credentials
    base.mode = input.mode
    base.cache = input.cache
    base.redirect = input.redirect
    base.integrity = input.integrity
    base.keepalive = input.keepalive
  }
  return { ...base, ...(init ?? {}) }
}

/** Errors the send itself threw, as opposed to a signing or credential failure before any send. */
const sendFailures = new WeakSet<object>()

/** Release a superseded response's body so undici does not keep its socket alive until GC. */
function releaseBody(response: Response | undefined): void {
  try {
    void response?.body?.cancel?.().catch(() => {
      // An errored stream can reject cleanup; it must not replace the request outcome.
    })
  } catch {
    // A mock/synthetic response may have no cancellable body; nothing to release.
  }
}

/**
 * Build a `@smithy` request handler that sends via the resolved `fetch`. The request URL, body,
 * and `init` options come from the ORIGINAL call (so the raw query and body bytes are exactly
 * what was signed); only the headers come from the signed `HttpRequest`. The fetch `Response` is
 * carried through untouched -- the body is never buffered or decoded here, so a binary response
 * body survives and nothing is read that a retry would need to re-read.
 */
function fetchRequestHandler(resolvedFetch: Fetch, sendUrl: string, method: string, body: unknown, init?: RequestInit) {
  return {
    handle: async (request: { headers: Record<string, string> }) => {
      const headers = new Headers()
      for (const [key, value] of Object.entries(request.headers)) {
        // `host` is forbidden in a fetch request (browsers reject it; undici derives it from
        // the URL). It was signed; the sent Host matches the URL.
        if (key.toLowerCase() === 'host') continue
        headers.set(key, value)
      }
      let resp: Response
      try {
        resp = await resolvedFetch(sendUrl, {
          ...(init ?? {}),
          method,
          headers,
          body: body as BodyInit | null | undefined,
        })
      } catch (err) {
        if (typeof err === 'object' && err !== null) sendFailures.add(err)
        throw err
      }
      const respHeaders: Record<string, string> = {}
      if (resp.headers && typeof resp.headers.forEach === 'function') {
        resp.headers.forEach((value, key) => {
          respHeaders[key] = value
        })
      }
      const carried: CarriedResponse = { statusCode: resp.status, headers: respHeaders, raw: resp }
      return { response: carried }
    },
  }
}

/**
 * A quiet logger for the `@smithy` stack. The stack logs retry/debug/info diagnostics to its
 * configured `logger`; defaulting it to `console` leaked that noise into the customer app's
 * console. Errors reach the caller as thrown exceptions / non-2xx responses, not through this
 * logger, so silencing it drops only internal diagnostics -- not error visibility.
 */
const NOOP_LOGGER = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

/**
 * Sign and send a data-plane request through the middleware stack, returning a fetch
 * `Response`.
 *
 * Fetch semantics are preserved: a non-2xx response resolves to a `Response` (never throws),
 * same as `fetch`. To make the retry middleware fire, the deserialize step throws a synthetic
 * retryable error carrying a response {@link isTransientRetryable} accepts; the loop retries,
 * and on exhaustion the final `Response` is rebuilt from the carried bytes.
 */
export async function sendSigned(opts: SendSignedOptions): Promise<SendSignedResult> {
  const maxAttempts = opts.maxAttempts ?? 3
  const resolvedFetch = opts.fetch ?? fetch

  // Dynamic import: keep the stack out of bundles that never sign. All from @smithy/core.
  const [
    { Client, Command },
    { StandardRetryStrategy, getRetryPlugin },
    { HttpRequest },
    { getSerdePlugin },
  ] = await Promise.all([
    import('@smithy/core/client'),
    import('@smithy/core/retry'),
    import('@smithy/core/transport'),
    import('@smithy/core/serde'),
  ])

  const url = new URL(urlOf(opts.input))
  const sendUrl = urlOf(opts.input) // original href: preserves the exact raw query that is signed
  const method = methodOf(opts.input, opts.init)
  const body = await resolveSignableBody(opts.input, opts.init)

  const headerRecord: Record<string, string> = { host: url.host }
  opts.headers.forEach((value, key) => {
    headerRecord[key] = value
  })

  const sendInit = forwardedRequestInit(opts.input, opts.init)
  const requestHandler =
    opts.requestHandler ?? fetchRequestHandler(resolvedFetch, sendUrl, method, body, sendInit)

  // Track the previous attempt's response so a retry can release its body. The FINAL response
  // (a success, or the last attempt on exhaustion) is returned to the caller, so only the
  // superseded intermediate ones are cancelled -- never the one we hand back.
  let supersededResponse: Response | undefined

  // The per-attempt credential applier (SigV4 signer, bearer setter, ...).
  const applyAuth = await opts.authScheme()

  // A failed send follows the shared rule, not the SDK's own error-code list: that list retries
  // a connection reset or `AbortSignal.timeout()`'s TimeoutError for ANY method, yet skips
  // undici's socket errors on a GET. A carried response (`__raw`) already passed
  // isTransientRetryable in deserialize; a failure before any send is left to the SDK.
  class BackendRetryStrategy extends StandardRetryStrategy {
    async refreshRetryTokenForRetry(token: any, errorInfo: any) {
      const error = errorInfo.error
      if (!sendFailures.has(error)) return super.refreshRetryTokenForRetry(token, errorInfo)
      if (!isRetryableSendError(error, method, sendInit.signal)) throw error
      return super.refreshRetryTokenForRetry(token, { ...errorInfo, errorType: 'TRANSIENT' })
    }
  }

  const config = {
    requestHandler,
    logger: NOOP_LOGGER,
    // The serializer middleware refuses to run without an endpoint provider; our serializer
    // builds the HttpRequest from the URL directly and ignores this value.
    endpoint: async () => ({ url: new URL(url.origin) }),
    retryStrategy: async () => new BackendRetryStrategy(async () => maxAttempts),
    maxAttempts: async () => maxAttempts,
    cacheMiddleware: false,
  }

  // Applies the caller credential to the request on every attempt. Registered at
  // finalizeRequest/low so the retry middleware (finalizeRequest/high) wraps it and re-enters
  // it per attempt (a fresh signature each try).
  const authMiddleware =
    () =>
    (next: (args: { request: unknown }) => Promise<unknown>) =>
    async (args: { request: unknown }) => {
      args.request = await applyAuth(args.request as never)
      return next(args)
    }

  // Hand-wired command around the free-form REST surface (no modeled shapes), so the typed
  // Command<Input, Output> generics are bypassed with `any`.
  class BackendRestCommand extends (Command as any) {
    resolveMiddleware(clientStack: any, configuration: any, options: any) {
      this.middlewareStack.use(getSerdePlugin(configuration, this.serialize, this.deserialize))
      getRetryPlugin(configuration).applyToStack(this.middlewareStack)
      this.middlewareStack.add(authMiddleware(), {
        step: 'finalizeRequest',
        name: 'backendRequestAuth',
        priority: 'low',
        override: true,
      })
      const stack = clientStack.concat(this.middlewareStack)
      return stack.resolve(
        (request: { request: unknown }) => configuration.requestHandler.handle(request.request, options ?? {}),
        { logger: configuration.logger }
      )
    }

    serialize = async () =>
      new HttpRequest({
        method,
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: url.pathname,
        query: queryFromRawSearch(url.search),
        headers: headerRecord,
        body,
      })

    deserialize = async (output: any) => {
      const carried = output as CarriedResponse
      if (isTransientRetryable(carried.statusCode, method, new Headers(carried.headers))) {
        // This attempt is being retried, so the PRIOR attempt's response is now superseded and
        // safe to release; keep this one (it becomes `__raw`, returned if retries are exhausted).
        releaseBody(supersededResponse)
        supersededResponse = carried.raw
        // Throw a retryable error so StandardRetryStrategy retries; carry status + headers (so
        // the retry strategy can read `Retry-After`) and the raw Response to return on exhaustion.
        const err: any = new Error(`Data-plane ${carried.statusCode}`)
        err.$metadata = { httpStatusCode: carried.statusCode }
        err.$response = { statusCode: carried.statusCode, headers: carried.headers }
        err.$fault = carried.statusCode >= 500 ? 'server' : 'client'
        err.__raw = carried.raw
        throw err
      }
      // Success supersedes the last retryable attempt's response; release it, keep this one.
      releaseBody(supersededResponse)
      // Pass the fetch Response straight through -- unbuffered, binary-safe.
      return { $metadata: { httpStatusCode: carried.statusCode }, response: carried.raw }
    }
  }

  const client = new Client(config as any)
  try {
    const out: any = await client.send(new BackendRestCommand() as any)
    return { response: out.response as Response, attempts: out.$metadata?.attempts ?? 1 }
  } catch (err: any) {
    // Retries exhausted (or a non-retryable throw that still carried a response): return the
    // last raw Response so the caller sees fetch semantics rather than a thrown error. That
    // response IS `supersededResponse`, so do NOT release it.
    if (err?.__raw) {
      return { response: err.__raw as Response, attempts: err?.$metadata?.attempts ?? maxAttempts }
    }
    // No carried response (e.g. the final attempt threw a network error before deserialize):
    // release the last superseded retryable response's body so its socket is not kept alive.
    releaseBody(supersededResponse)
    throw err
  }
}

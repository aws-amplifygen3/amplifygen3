import { isAuthError } from '@aws-amplifygen3/auth-js'
import { isRequest } from '@aws-amplifygen3/auth-js'
import { isRetryableSendError } from '@aws-amplifygen3/auth-js'
import { isTransientRetryable } from '@aws-amplifygen3/auth-js'
import { methodOf } from '@aws-amplifygen3/auth-js'
import { parseRetryAfter } from '@aws-amplifygen3/auth-js'

import { parseApiKey } from './apiKey'
import type { BearerClaims } from './bearer'
import { BearerTokenError } from './bearer'
import { parseBearerToken } from './bearer'
import { sendSigned } from './sigv4'
import { sigV4Scheme } from './sigv4'
import type { AwsCredentialsProvider } from './types'
import type { RefusedTokenHandler } from './types'
import type { WebTokenProvider } from './types'

type Fetch = typeof fetch

/**
 * `error.code` on a data request whose bearer token the client refused without sending it. The
 * same code the backend answers a token it refuses with, so a caller handles one code.
 */
export const BEARER_REFUSED_ERROR_CODE = 'invalid_credential'

const PUBLISHABLE_KEY_AS_BEARER =
  "it is this backend's publishable key. The publishable key goes only in the `apikey` " +
  'header, which this client sets for you; `Authorization: Bearer` carries a signed-in ' +
  "user's JWT."

/** Whether `token` is a publishable key: this client's own, or any new-format one. */
function isPublishableKey(token: string, publishableKey: string | undefined): boolean {
  return token === publishableKey || parseApiKey(token)?.apikeyType === 'publishable'
}

/**
 * The 401 a refused bearer token gets instead of a thrown error. Thrown inside `fetch`, the
 * refusal reached postgrest-js as a network failure (`status: 0`), which callers read as an
 * outage. The backend would refuse the same token with a 401, so answer it as one, saying it
 * was never sent. Where `Response` is unavailable, throw as before.
 */
function refuseBearer(reason: string, hint: string): Response {
  const message = `The bearer token was not sent: ${reason}`
  if (typeof Response === 'undefined') throw new BearerTokenError(message)
  const body = { message, code: BEARER_REFUSED_ERROR_CODE, details: null, hint }
  return new Response(JSON.stringify(body), {
    status: 401,
    statusText: 'Unauthorized',
    headers: { 'content-type': 'application/json' },
  })
}

/** The refusal for a publishable key sent as the bearer token, or `null` for any other value. */
function refusePublishableKeyBearer(
  authorization: string | null,
  publishableKey: string | undefined
): Response | null {
  const token = authorization?.replace(/^Bearer\s+/i, '')
  if (!token || !isPublishableKey(token, publishableKey)) return null
  return refuseBearer(PUBLISHABLE_KEY_AS_BEARER, 'Send no `Authorization` header for anon access.')
}

/**
 * Credentials that authenticate each request with an AWS SigV4 signature — the service
 * credential: on a deployed stack every SigV4 caller is `service_role` (RLS bypassed).
 */
export class SigV4Credentials {
  /** `region` overrides the signing region; omitted, it is read off the request host. */
  constructor(
    readonly provider: AwsCredentialsProvider,
    readonly region?: string
  ) {}
}

/**
 * Credentials that authenticate each request with a customer JWT sent as
 * `Authorization: Bearer <token>` — the scheme DERIVED from a key with no bound IAM role. The
 * token is supplied per request by `tokenProvider`. The token is NOT verified client-side (the
 * data plane validates it); it is only parsed to fail fast on something that is not a well-formed
 * JWT.
 *
 * `optional` distinguishes the two token sources: an EXPLICIT `webTokenProvider` is required (an
 * empty token is an error — the caller declared intent to authenticate), while the IMPLICIT
 * BetterAuth session is OPTIONAL — no active session means the request falls through to `anon`
 * (only the `apikey` is sent). That is what lets one client be `anon` before sign-in and
 * `authenticated` after, with no option to set.
 *
 * `onRefused` is told a token the backend refused as a credential ({@link isCredentialRefusal})
 * and resolves the token to use instead, or `null` when there is none. Only the implicit session
 * has one: the client owns that token, while an explicit `webTokenProvider`'s token is the
 * caller's to replace.
 */
export class BearerCredentials {
  constructor(
    readonly tokenProvider: WebTokenProvider,
    readonly optional = false,
    readonly onRefused?: RefusedTokenHandler
  ) {}
}

/**
 * Whether `response` is the backend refusing the request's credential (a 401 whose `code` is
 * {@link BEARER_REFUSED_ERROR_CODE}, which a deployed and a local backend both refuse a credential
 * with before the request reaches the database). A 401 from the database itself (PostgREST, or a
 * function's `PT401`) carries its own code and passes through, since that request already ran.
 * Reads a clone, so the caller still gets the body.
 *
 * A response to `HEAD` has no body, so a refused `HEAD` request is never recognized: nothing
 * else tells it from a database's own 401, which must pass through.
 */
async function isCredentialRefusal(response: Response): Promise<boolean> {
  if (response.status !== 401) return false
  try {
    const body: unknown = await response.clone().json()
    const code = (body as { code?: unknown } | null)?.code
    return code === BEARER_REFUSED_ERROR_CODE
  } catch {
    return false
  }
}

/**
 * Whether a rejection of {@link BearerCredentials.onRefused} is the session read itself refused
 * as a credential (a 401/403 `AuthError`, e.g. a refused `apikey`), which a later read would meet
 * again, rather than a failure that can pass (the auth server unreachable).
 */
function isRefusedRead(err: unknown): boolean {
  return isAuthError(err) && (err.status === 401 || err.status === 403)
}

/**
 * Whether `fresh` names the same user as `sent`: the same `sub` from the same `iss`. A request
 * made as one user is never re-sent as another, such as a user another tab signed in meanwhile.
 */
function sameUser(sent: BearerClaims | undefined, fresh: BearerClaims | undefined): boolean {
  return sent?.sub !== undefined && sent.sub === fresh?.sub && sent.iss === fresh?.iss
}

/**
 * Resolved credentials passed internally to {@link fetchWithAuth}.
 *
 * Public options (`awsCredentialsProvider`, `webTokenProvider`, `bearer`) are resolved
 * into one of these at client construction, so `fetchWithAuth` never sees the raw option
 * names. Each variant is its own class, so the request path discriminates with `instanceof`
 * and the credential's own data travels with it — adding a new auth mechanism means adding
 * a class here.
 *
 * A local `aws amplifygen3 local run` stack has NO variant of its own: local `service_role` is
 * {@link SigV4Credentials} with placeholder credentials (the gateway checks only that the
 * request is signed), local `authenticated` is {@link BearerCredentials} (a real Bearer JWT
 * the gateway validates against the local auth server's JWKS), and local `anon` sends only
 * the `hpk_v1.local` `apikey`. The SDK never fabricates an `X-AmplifyGen3-Identity` header; the
 * gateway plays the Router locally.
 */
export type BackendCredentials = SigV4Credentials | BearerCredentials

export const resolveFetch = (customFetch?: Fetch): Fetch => {
  if (customFetch) {
    return (...args: Parameters<Fetch>) => customFetch(...args)
  }
  return (...args: Parameters<Fetch>) => fetch(...args)
}

/** Max transport attempts (including the first) on the plain-fetch (bearer / anon) paths. */
const TRANSPORT_RETRY_ATTEMPTS = 4

/** Longer server hints are returned to the caller instead of blocking the request. */
const MAX_RETRY_AFTER_SECONDS = 20

/** Uniform jitter in [b/2, b), with b = 500ms doubling each attempt (1-based). */
const transportRetryDelayMs = (attempt: number): number =>
  500 * 2 ** (attempt - 1) * (0.5 + Math.random() / 2)

/** Wait `ms`, rejecting with the abort reason as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Release a superseded response's body without delaying the next attempt: nothing reads it. A
 * custom `fetch` may return a body that is not a WHATWG stream (a Node stream has no `cancel`),
 * or a `cancel` that returns no promise, so a failure here never stops the retry.
 */
function releaseBody(response: Response): void {
  try {
    const cancelled: unknown = (response.body as { cancel?: () => unknown } | null)?.cancel?.()
    if (cancelled instanceof Promise) {
      cancelled.catch(() => {
        // Cleanup failure must not prevent the next attempt.
      })
    }
  } catch {
    // Nothing to release.
  }
}

/**
 * Send a bearer or anon request through `fetch`, retrying a transient data-plane outcome.
 * Retry eligibility is shared with the SigV4 path via {@link isTransientRetryable} and
 * {@link isRetryableSendError}. Only the waiting policy differs: plain fetch honors readable
 * delta-seconds or HTTP-date hints up to 20 seconds, with jittered backoff as the minimum.
 * Longer hints return the response without retrying; absent/invalid hints use backoff.
 * SigV4 ({@link sendSigned}) delegates hint parsing and delays to Smithy's strategy, which
 * can retry after a bounded delay even when the hint exceeds 20 seconds.
 *
 * Retry re-invokes `fetch(input, init)`, so it only applies to a re-sendable string/URL input (the
 * SDK's PostgREST calls); a `Request` input, whose body is a one-shot stream, is sent exactly once.
 */
async function fetchWithTransientRetry(
  fetch: Fetch,
  input: Parameters<Fetch>[0],
  init: Parameters<Fetch>[1],
  maxAttempts: number
): Promise<Response> {
  const reSendable = !isRequest(input)
  const method = methodOf(input, init)
  const signal = init?.signal
  for (let attempt = 1; ; attempt++) {
    let response: Response
    try {
      response = await fetch(input, init)
    } catch (err) {
      if (!reSendable || !isRetryableSendError(err, method, signal) || attempt >= maxAttempts) {
        throw err
      }
      await sleep(transportRetryDelayMs(attempt), signal)
      continue
    }
    const retryable = reSendable && isTransientRetryable(response.status, method, response.headers)
    if (!retryable || attempt >= maxAttempts) return response
    const hintSecs = parseRetryAfter(response.headers.get('retry-after'))
    if (hintSecs !== undefined && hintSecs > MAX_RETRY_AFTER_SECONDS) return response
    const delayMs = Math.max((hintSecs ?? 0) * 1000, transportRetryDelayMs(attempt))
    releaseBody(response)
    await sleep(delayMs, signal)
  }
}

/**
 * The backend's gateway auth scheme.
 *
 * Every data-plane request carries an `apikey` header, and the role is decided by what is
 * layered on top of it:
 *
 * - **anon** - the branch's publishable key as
 *   `apikey`, and nothing else. Safe to embed in frontend code. The gateway validates the
 *   key, resolves the request to the `anon` role, and signs the internal identity JWT it
 *   forwards to PostgREST; the client never constructs a JWT.
 * - **authenticated** — a customer JWT as `Authorization: Bearer` (an explicit
 *   `webTokenProvider`, else the BetterAuth session). The publishable key still travels as
 *   `apikey` (it identifies the branch); the data plane validates the token. When it refuses
 *   the session's JWT ({@link isCredentialRefusal}), the session is re-read once
 *   ({@link BearerCredentials.onRefused}): a fresh JWT for the same user re-sends the request
 *   once, and an ended session returns the refusal. A `HEAD` request's refusal has no body to
 *   recognize it by, so it is returned as is.
 * - **service_role** — any SigV4-signed request (`awsCredentialsProvider`). The signature alone
 *   grants it; the Router ignores the `apikey` on a signed request. Server-side only.
 *
 * The client still sends an `apikey` on every request and rejects a request with none.
 *
 * ## AWS SigV4 (server-side)
 *
 * When `awsCredentialsProvider` is supplied, each request is signed with the provided AWS
 * credentials (signing name `amplifygen3`; see `sigv4.ts`); the AWS signature is the caller
 * credential and makes the caller `service_role`. The `apikey` header (the client key by
 * default) is set before signing, but the Router ignores it on a signed request. The Router
 * verifies the signature and the Gateway mints the internal JWT for the subservices. SigV4 is a Node-only path (the AWS
 * credential providers are Node-only), so it never runs in a browser bundle.
 *
 * `retry: false` sends every request exactly once, on every path; a refused session JWT is
 * still re-read, so the next request carries the fresh one.
 *
 * `unsignable` is why a signed request to this client's base URL can never verify
 * (`signedBaseUrlRefusal`): when set, every SigV4 request rejects with it and nothing is sent. The
 * bearer and anon paths ignore it.
 */
export const fetchWithAuth = (
  publishableKey: string | undefined,
  customFetch?: Fetch,
  credentials?: BackendCredentials,
  { retry = true, unsignable }: { retry?: boolean; unsignable?: string | null } = {}
): Fetch => {
  const fetch = resolveFetch(customFetch)
  const maxAttempts = retry ? TRANSPORT_RETRY_ATTEMPTS : 1
  // A JWT whose refusal a session re-read cannot cure: the re-read was itself refused as a
  // credential (`isRefusedRead`), or the fresh JWT it handed out was refused again. Its later
  // refusals answer at once, so a backend that refuses every request (a revoked `apikey`, a fault
  // on its side) costs one re-read per JWT, not one per request. A re-read that failed any other
  // way is tried again on the next refusal, or a passing outage would strand a dead JWT.
  let unrecoverable: string | null = null

  return async (input, init) => {
    const headers = new Headers(init?.headers)

    // SigV4 and a caller-supplied `Authorization` are mutually exclusive.
    // When signing with AWS credentials the signature is applied as `Authorization`
    // below, which would silently overwrite a caller-supplied `Authorization`. Fail fast
    // before any signing work so the signed transport is never reached.
    //
    // The credential can arrive two ways: in `init.headers` (captured in `headers`
    // above) or on a `Request` passed as `input`. Inspect both.
    const inputAuthorization =
      typeof Request !== 'undefined' &&
      input instanceof Request &&
      input.headers.has('Authorization')
    // The caller-supplied `Authorization`, from whichever of the two sources carries it.
    const suppliedAuthorization = (): string | null =>
      headers.has('Authorization')
        ? headers.get('Authorization')
        : inputAuthorization
          ? (input as Request).headers.get('Authorization')
          : null
    if (
      credentials instanceof SigV4Credentials &&
      (headers.has('Authorization') || inputAuthorization)
    ) {
      throw new Error(
        'SigV4 credentials cannot be combined with a caller-supplied `Authorization` ' +
          'header (for example a token via `global.headers`). ' +
          'Use one credential scheme or the other.'
      )
    }

    // The `apikey` header carries the branch publishable key, and on the SigV4 path it is set
    // BEFORE signing so it is part of the signed header set. A caller-supplied `apikey` (via
    // `global.headers`) wins; otherwise default to `publishableKey`.
    const callerSuppliedApikey = headers.has('apikey')
    if (!callerSuppliedApikey && publishableKey) {
      headers.set('apikey', publishableKey)
    }

    // An unsigned request must carry the publishable key; reject one that has neither a
    // caller-supplied `apikey` nor a configured client key, mirroring the gateway, which
    // refuses a keyless unsigned request. A SigV4-signed request needs no key: the signature
    // is the credential, and the backend ignores any `apikey` it carries.
    if (!callerSuppliedApikey && !publishableKey && !(credentials instanceof SigV4Credentials)) {
      throw new Error(
        'A request requires an API key. Set the branch publishable key when creating ' +
          'the client, or pass `apikey` via `global.headers`.'
      )
    }

    // Without credentials the request is `anon` (the publishable key identifies the branch);
    // `authenticated` comes from the bearer path and `service_role` from the SigV4 path below.

    if (credentials instanceof SigV4Credentials) {
      if (unsignable) throw new Error(unsignable)
      // Hand the request to the signed transport — it signs over the full header set assembled
      // above (apikey, caller headers) and sends through THIS resolved `fetch` with
      // retry/backoff. The anon / local paths below never load the AWS stack.
      const { response } = await sendSigned({
        input,
        init,
        headers,
        authScheme: sigV4Scheme({
          credentialsProvider: credentials.provider,
          region: credentials.region,
        }),
        fetch,
        maxAttempts: retry ? undefined : 1,
      })
      return response
    }

    if (credentials instanceof BearerCredentials) {
      // Bearer mode owns the `Authorization` header; a caller-supplied one is ambiguous, so
      // fail fast rather than silently overwrite it.
      if (headers.has('Authorization') || inputAuthorization) {
        const refusal = refusePublishableKeyBearer(suppliedAuthorization(), publishableKey)
        if (refusal) return refusal
        throw new Error(
          'Bearer auth mode sets the `Authorization` header; do not also supply an ' +
            '`Authorization` header via `global.headers` or the request.'
        )
      }
      const token = await credentials.tokenProvider()
      let claims: BearerClaims | undefined
      if (!token) {
        // OPTIONAL bearer (implicit BetterAuth session): no active session -> send only the
        // `apikey` and let the gateway resolve `anon`. This is what makes one client `anon`
        // before sign-in and `authenticated` after. A REQUIRED bearer (an explicit
        // `webTokenProvider`) still errors here -- the caller declared intent to authenticate.
        if (!credentials.optional) {
          throw new Error('Bearer `tokenProvider` returned an empty token.')
        }
      } else {
        // Parse (do not verify) the token: this fails fast on something that is not a well-formed
        // JWT, or on the publishable key (a new-format one IS a well-formed JWS). The data plane is
        // the authority on whether the token is valid.
        const refusal = refusePublishableKeyBearer(token, publishableKey)
        if (refusal) return refusal
        try {
          claims = parseBearerToken(token).claims
        } catch (err) {
          if (!(err instanceof BearerTokenError)) throw err
          return refuseBearer(
            `it is not a valid JWT (${err.message})`,
            "The token provider must return the signed-in user's JWT."
          )
        }
        headers.set('Authorization', `Bearer ${token}`)
      }
      // Plain fetch (no AWS/smithy signing stack) keeps bearer — the browser-facing mode —
      // lightweight; the publishable key still travels as `apikey` to identify the branch. Wrap
      // it in the transient retry so bearer has the same warm-up/load resilience as SigV4.
      const response = await fetchWithTransientRetry(
        fetch,
        input,
        { ...init, headers },
        maxAttempts
      )
      if (
        !token ||
        token === unrecoverable ||
        !credentials.onRefused ||
        !(await isCredentialRefusal(response))
      ) {
        return response
      }
      // The backend refused the session's JWT before the request reached the database, so the
      // request can be sent again. The session decides what with: a fresh JWT for the same user,
      // or nothing, in which case the refusal is the answer (later requests go out as `anon`). A
      // failed session read, a fresh token that is not a JWT, or one for another user also answers
      // with the refusal, never with a quiet `anon` re-send or one as someone else.
      let fresh: string | null
      let freshClaims: BearerClaims | undefined
      try {
        fresh = await credentials.onRefused(token)
        if (fresh) freshClaims = parseBearerToken(fresh).claims
      } catch (err) {
        if (isRefusedRead(err)) unrecoverable = token
        return response
      }
      if (
        !fresh ||
        fresh === token ||
        !retry ||
        isRequest(input) ||
        !sameUser(claims, freshClaims)
      ) {
        return response
      }
      headers.set('Authorization', `Bearer ${fresh}`)
      const resent = await fetchWithTransientRetry(fetch, input, { ...init, headers }, maxAttempts)
      if (await isCredentialRefusal(resent)) unrecoverable = fresh
      return resent
    }

    if (credentials != null) {
      // Exhaustive guard: credentials was supplied but is none of the known types.
      throw new Error(
        'Unrecognized credentials; expected SigV4Credentials or BearerCredentials.'
      )
    }

    // No credentials: the request carries only the standard `apikey` and is `anon`. The gateway
    // mints + signs the identity; the SDK does NOT fabricate an `X-AmplifyGen3-Identity` header (that
    // is the Router's job, played by the gateway in local dev). Same transient retry as the bearer
    // path above (SigV4 gets it from @smithy).
    if (headers.has('Authorization') || inputAuthorization) {
      const refusal = refusePublishableKeyBearer(suppliedAuthorization(), publishableKey)
      if (refusal) return refusal
    }
    return fetchWithTransientRetry(fetch, input, { ...init, headers }, maxAttempts)
  }
}

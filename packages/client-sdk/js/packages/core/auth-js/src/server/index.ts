import BackendAuthClient from '../BackendAuthClient'
import { LOCAL_SIGNING_REGION } from '../lib/aws-credentials'
import { localPlaceholderCredentialsProvider } from '../lib/aws-credentials'
import { SESSION_COOKIE_NAMES } from '../lib/constants'
import { AuthError } from '../lib/errors'
import { assertSecureTransport } from '../lib/helpers'
import { backendPath } from '../lib/helpers'
import { defaultStorageKey } from '../lib/helpers'
import { isLocalMode } from '../lib/helpers'
import { resolveFetch } from '../lib/helpers'
import { signedBaseUrlRefusal } from '../lib/helpers'
import { defaultChainCredentialsProvider } from '../lib/node-credential-chain'
import { sigV4Scheme } from '../lib/request-auth'
import type { CookieIO } from '../lib/session-cookie'
import type { SessionCookie } from '../lib/session-cookie'
import { CookieStorage } from '../lib/session-cookie'
import { parseCookieHeader } from '../lib/session-cookie'
import { sendSigned } from '../lib/signed-transport'
import { SessionJar } from '../lib/token-mode'
import { tokenModeFetch } from '../lib/token-mode'
import { parseResponseBody } from '../lib/transport'
import type { AwsCredentialsProvider } from '../lib/types'
import type { Session } from '../lib/types'
import type { User } from '../lib/types'

// The Node default credential chain, re-used by @aws-amplifygen3/db-js's connector. Server-only:
// it must stay off every browser entry (test/browser-bundle.test.ts).
export { defaultChainCredentialsProvider }
export type { SessionCookie, SessionCookieOptions } from '../lib/session-cookie'
export { serializeCookie } from '../lib/session-cookie'

/**
 * A source of request cookies the SSR helper can read.
 *
 * On a server there is no ambient cookie jar and `credentials: 'include'` does
 * nothing, so the caller hands in the incoming request's cookies in whatever
 * shape their framework provides:
 *
 * - a raw `Cookie` header string (`'__Host-amplifygen3.session_token=abc; other=1'`);
 * - a `Headers` object (its `cookie` header is read);
 * - a `Request` (its `headers` are read);
 * - a plain record of cookie name → value;
 * - an object with `get(name)` returning a value or `{ value }`
 *   (Next.js `cookies()`, `request.cookies`).
 */
export type CookieSource =
  | string
  | Headers
  | Request
  | Record<string, string>
  | { get(name: string): string | { value: string } | undefined | null }

/** Options for {@link createServerAuth}. */
export interface ServerAuthOptions {
  /** Base URL of the backend's auth service, e.g. `https://<backend>/auth`. */
  baseUrl?: string
  /** Alias for {@link ServerAuthOptions.baseUrl}. */
  url?: string
  /**
   * The branch's publishable key (the one the browser client is created with), sent as
   * `apikey` on every request. Required: a deployed backend refuses any `/auth/*` request
   * without it, so a session read without the key would always come back signed out.
   */
  publishableKey: string
  /** The incoming request's cookies (see {@link CookieSource}). */
  cookies?: CookieSource
  /**
   * The incoming request's headers, used to forward the whole `Cookie` header
   * verbatim when {@link ServerAuthOptions.cookies} is not given. Accepts a
   * `Headers`, a `Request`, or a plain record.
   */
  headers?: Headers | Request | Record<string, string>
  /** Custom `fetch`; defaults to the global. */
  fetch?: typeof fetch
  /**
   * The browser client's `storageKey`, which names its `sessionStore: 'cookie'` session cookie
   * (`__Host-<storageKey>.session`). Omitted, the cookie is looked up under the key
   * `createClient` gives this backend's host by default, then under the bare auth client's
   * default (`backend-auth-token`).
   */
  storageKey?: string
  /**
   * Whether the browser's session cookie is the host-locked `__Host-` one, as on an `https:` app
   * and on `http://localhost` in Chrome and Firefox. Defaults to `true`; set `false` only for an
   * app served over plain `http:` elsewhere in development (or in Safari), whose browser client
   * writes the cookie without the prefix. A cookie without the prefix can be set by
   * any host of the app's site, so it is never read unless this says so.
   */
  secureCookies?: boolean
  /**
   * Persists the session cookie when the backend changes the session during a read (it extends a
   * session nearing expiry, or ends one). Called with every cookie to set; an empty value with
   * `maxAge: 0` removes one. Only the `sessionStore: 'cookie'` session is written; the backend's
   * own cookie is never rewritten here.
   *
   * Write each cookie with its `options` onto the response (Next.js middleware:
   * `response.cookies.set(name, value, options)`). A React Server Component cannot set cookies;
   * a function that throws (its `cookies().set` does) does not fail the read, and middleware
   * persists the write on the next request.
   */
  setCookies?: (cookies: SessionCookie[]) => void
}

/**
 * A read-only, server-side view of the session for RSC / loaders / middleware.
 *
 * There is no store and no subscription — a server renders once — so this
 * exposes only the imperative reads.
 */
export interface ServerAuth {
  /** The current session (a JWT minted from the forwarded cookie), or null. */
  getSession(): Promise<{ data: { session: Session | null }; error: AuthError | null }>
  /** The server-authoritative user (`GET /auth/get-session`), or null. */
  getUser(): Promise<{ data: { user: User | null }; error: AuthError | null }>
}

/** Reads a header value from a `Headers`, a `Request`, or a plain record. */
function readHeader(
  source: Headers | Request | Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!source) {
    return undefined
  }
  const headers = source instanceof Request ? source.headers : source
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined
  }
  // Plain record: match case-insensitively.
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      return headers[key]
    }
  }
  return undefined
}

/**
 * Builds `name=value` pairs for the session cookie names present in a structured
 * source, using `lookup` to read each name's value. Restricting to
 * {@link SESSION_COOKIE_NAMES} keeps unrelated cookies out of the forwarded
 * header regardless of whether the source is a jar or a plain record.
 */
function collectSessionCookiePairs(lookup: (name: string) => string | undefined): string[] {
  const pairs: string[] = []
  for (const name of SESSION_COOKIE_NAMES) {
    const value = lookup(name)
    if (value) {
      pairs.push(`${name}=${value}`)
    }
  }
  return pairs
}

/**
 * Scopes a raw `Cookie` header string to only the session cookie names. A name the header
 * carries more than once is forwarded every time: a second copy can be one another site under
 * the backend's parent domain set, and the backend refuses a session it cannot tell apart.
 */
function scopeCookieHeader(header: string | undefined): string | undefined {
  if (!header) {
    return undefined
  }
  const parts = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.indexOf('=') > 0)
  const pairs = SESSION_COOKIE_NAMES.flatMap((name) =>
    parts.filter(
      (part) => part.slice(0, part.indexOf('=')).trim() === name && part.length > name.length + 1
    )
  )
  return pairs.length > 0 ? pairs.join('; ') : undefined
}

/**
 * Resolves the `Cookie` header to forward to the auth server from the provided
 * cookie/header sources. Returns `undefined` when no session cookie is present
 * (the normal signed-out case).
 *
 * Every source type — a raw header string, a `Request`/`Headers`, a Next.js
 * `cookies()` jar, and a plain record — is scoped to {@link SESSION_COOKIE_NAMES},
 * so unrelated third-party cookies are never forwarded to the backend's auth origin.
 * When a source yields no session cookie, resolution falls through to the
 * incoming request's `headers`, so passing an empty jar/record alongside
 * `headers` still works.
 */
function resolveCookieHeader(
  options: Pick<ServerAuthOptions, 'cookies' | 'headers'>
): string | undefined {
  const { cookies } = options

  if (typeof cookies === 'string') {
    const scoped = scopeCookieHeader(cookies)
    if (scoped) {
      return scoped
    }
  } else if (cookies instanceof Request) {
    const scoped = scopeCookieHeader(cookies.headers.get('cookie') ?? undefined)
    if (scoped) {
      return scoped
    }
  } else if (cookies instanceof Headers) {
    const scoped = scopeCookieHeader(cookies.get('cookie') ?? undefined)
    if (scoped) {
      return scoped
    }
  } else if (cookies && typeof (cookies as { get?: unknown }).get === 'function') {
    // Next.js cookies() / request.cookies.
    const getter = cookies as { get(name: string): string | { value: string } | undefined | null }
    const pairs = collectSessionCookiePairs((name) => {
      const raw = getter.get(name)
      return typeof raw === 'string' ? raw : (raw?.value ?? undefined)
    })
    if (pairs.length > 0) {
      return pairs.join('; ')
    }
  } else if (cookies && typeof cookies === 'object') {
    // Plain name → value record.
    const record = cookies as Record<string, string>
    const pairs = collectSessionCookiePairs((name) => record[name] ?? undefined)
    if (pairs.length > 0) {
      return pairs.join('; ')
    }
  }

  // Fall back to the incoming request's Cookie header, likewise scoped.
  return scopeCookieHeader(readHeader(options.headers, 'cookie'))
}

/**
 * Reads one cookie by name from a {@link CookieSource}, falling through to `headers` when the
 * source does not carry it. A name a `Cookie` header carries twice reads as absent.
 */
function cookieLookup(
  cookies: CookieSource | undefined,
  headers?: Headers | Request | Record<string, string>
): (name: string) => string | undefined {
  const fromHeader = (header: string | null | undefined) => {
    const parsed = parseCookieHeader(header)
    return (name: string) => parsed.get(name) || undefined
  }
  let primary: (name: string) => string | undefined = () => undefined
  if (typeof cookies === 'string') primary = fromHeader(cookies)
  else if (cookies instanceof Request) primary = fromHeader(cookies.headers.get('cookie'))
  else if (cookies instanceof Headers) primary = fromHeader(cookies.get('cookie'))
  else if (cookies && typeof (cookies as { get?: unknown }).get === 'function') {
    const getter = cookies as { get(name: string): string | { value: string } | undefined | null }
    primary = (name) => {
      const raw = getter.get(name)
      return (typeof raw === 'string' ? raw : raw?.value) || undefined
    }
  } else if (cookies && typeof cookies === 'object') {
    const record = cookies as Record<string, string>
    primary = (name) => record[name] || undefined
  }
  const fallback = fromHeader(readHeader(headers, 'cookie'))
  return (name) => primary(name) ?? fallback(name)
}

/** A jar read from the request, and the call that lets its held-back writes reach `setCookies`. */
interface RequestJar {
  jar: SessionJar
  release: () => void
}

/**
 * The browser's `sessionStore: 'cookie'` jars (`lib/session-cookie.ts`) in the incoming request
 * that hold a live session (any session when `checksExpiry` is false), host key first. Writes go
 * to `setCookies` (held until `release` when `holdWrites`) and are read back by later requests.
 */
function requestJars(
  options: Pick<
    ServerAuthOptions,
    'cookies' | 'headers' | 'storageKey' | 'secureCookies' | 'setCookies'
  >,
  baseUrl: string | undefined,
  checksExpiry = true,
  holdWrites = false
): RequestJar[] {
  const lookup = cookieLookup(options.cookies, options.headers)
  let hostKey: string[] = []
  try {
    hostKey = baseUrl ? [defaultStorageKey(new URL(baseUrl).hostname)] : []
  } catch {
    // A base URL the parser rejects names no default key; createServerAuth reports it on use.
  }
  const keys = options.storageKey ? [options.storageKey] : [...hostKey, 'backend-auth-token']
  return keys
    .map((key) => {
      const written = new Map<string, string>()
      const held: SessionCookie[][] = []
      let open = !holdWrites
      const emit = (cookies: SessionCookie[]) => {
        try {
          options.setCookies?.(cookies)
        } catch {
          // The read already succeeded; a caller that cannot set cookies here (a React Server
          // Component's cookies().set throws) still gets it, and later reads see `written`.
        }
      }
      const io: CookieIO = {
        get: (name) => (written.has(name) ? written.get(name) || undefined : lookup(name)),
        set: (cookies) => {
          for (const cookie of cookies)
            written.set(cookie.name, cookie.options.maxAge > 0 ? cookie.value : '')
          if (open) emit(cookies)
          else held.push(cookies)
        },
      }
      const store = new CookieStorage(io, options.secureCookies ?? true)
      const release = () => {
        open = true
        held.splice(0).forEach(emit)
      }
      return { jar: new SessionJar(store, `${key}:session`, checksExpiry), release }
    })
    .filter(({ jar }) => jar.hasSession())
}

/**
 * Extracts the backend's session cookie value from a request, for middleware that
 * only needs to know whether a session cookie is *present* (e.g. to gate a
 * redirect) without validating it.
 *
 * This is this SDK's analogue of better-auth's `getSessionCookie` from
 * `better-auth/cookies`. It is an **existence check only** — it does not contact
 * the server and does not prove the cookie is a live session. Prefers the host-locked
 * `__Host-` variant, then `__Secure-` (HTTPS), then plain (see {@link SESSION_COOKIE_NAMES}). A
 * name the request carries more than once reads as no cookie, since the backend reads no session
 * from it either.
 *
 * A browser client with `sessionStore: 'cookie'` keeps the session in its own cookie on the app's
 * host instead; when the request carries one with a session this server's clock does not call
 * expired, this returns that session's token. Pass the same `storageKey` (or the backend's
 * `baseUrl`, from which `createClient`'s default key comes) and `secureCookies` as
 * {@link createServerAuth}: without `storageKey` or `baseUrl` it finds only a jar stored under
 * the bare `backend-auth-token` key.
 *
 * @param source The incoming request's cookies (see {@link CookieSource}).
 * @param options Which `sessionStore: 'cookie'` cookie to read (see {@link ServerAuthOptions}).
 * @returns The cookie value, or `null` when no session cookie is present.
 *
 * @example
 * ```ts
 * import { getSessionCookie } from '@aws-amplifygen3/auth-js/server'
 *
 * export function middleware(request: Request) {
 *   if (!getSessionCookie(request)) return Response.redirect(new URL('/login', request.url))
 * }
 * ```
 */
export function getSessionCookie(
  source: CookieSource,
  options: Pick<ServerAuthOptions, 'storageKey' | 'secureCookies' | 'baseUrl' | 'url'> = {}
): string | null {
  const [first] = requestJars({ cookies: source, ...options }, options.baseUrl ?? options.url)
  if (first) return first.jar.sessionToken()
  const header = resolveCookieHeader({ cookies: source })
  if (!header) {
    return null
  }
  // Every non-empty copy, in order: a name repeated here is one the backend refuses as no session.
  const copies = header
    .split(';')
    .map((part) => part.trim())
    .map((part) => [
      part.slice(0, part.indexOf('=')).trim(),
      part.slice(part.indexOf('=') + 1).trim(),
    ])
    .filter(([name, value]) => name && value)
  for (const name of SESSION_COOKIE_NAMES) {
    const values = copies.filter(([n]) => n === name).map(([, value]) => value)
    if (values.length > 0) {
      return values.length === 1 ? values[0] : null
    }
  }
  return null
}

/**
 * Creates a server-side auth reader that reads the session from the incoming request's
 * cookies.
 *
 * When the browser client runs in token mode with `sessionStore: 'cookie'` (a backend on another
 * host than the app), the request carries that client's session cookie instead; this forwards it
 * as `X-AmplifyGen3-Session`, as the browser does, and hands a session the backend changes to
 * {@link ServerAuthOptions.setCookies}. Its reads are GETs, which the backend's cross-site check
 * passes; a server POST carrying the session would have to name a trusted `Origin`.
 *
 * On the server the browser is not present to attach the HTTP-only
 * `__Host-amplifygen3.session_token` cookie, so the caller passes the incoming request's
 * cookies (or headers) and this wraps `fetch` to forward them as a `Cookie`
 * header on every auth request. `GET /auth/token` then mints the JWT exactly as
 * it does in the browser (the auth server's `extractToken` accepts the cookie).
 *
 * Read-only: no store, no subscription, no persistence — a server render is a
 * single pass. Use it from RSC, route handlers, loaders, and middleware.
 *
 * ## Why read-only
 *
 * The OAuth / magic-link callback hits the auth server (`/auth/callback/:providerId`,
 * magic-link verify), which exchanges the code/token, sets the `__Host-amplifygen3.session_token`
 * cookie itself, and redirects to the app's `callbackURL`, so the browser lands already
 * authenticated. The app server has no code exchange to run and no cookie to write back:
 * this helper only reads the forwarded request cookies and mints the JWT via
 * `GET /auth/token`. The backend has no refresh token, so the app server never rotates the
 * backend's cookie. The one write is a `sessionStore: 'cookie'` session the backend extended or
 * ended during a read, which goes to {@link ServerAuthOptions.setCookies}.
 *
 * @example
 * ```ts
 * import { createServerAuth } from '@aws-amplifygen3/auth-js/server'
 * import { cookies } from 'next/headers'
 *
 * const auth = createServerAuth({
 *   baseUrl: 'https://<backend>/auth',
 *   publishableKey: process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY!,
 *   cookies: await cookies(),
 * })
 * const { data } = await auth.getSession()
 * ```
 *
 * @param options See {@link ServerAuthOptions}.
 */
export function createServerAuth(options: ServerAuthOptions): ServerAuth {
  const baseUrl = options.baseUrl ?? options.url
  if (!baseUrl) {
    throw new Error('createServerAuth requires a baseUrl (or url).')
  }
  if (!options.publishableKey) {
    throw new Error("createServerAuth requires the branch's publishableKey.")
  }

  const baseFetch = resolveFetch(options.fetch)

  const cookieHeader = resolveCookieHeader(options)

  // Wrap fetch to forward the incoming Cookie header. `credentials: 'include'`
  // is set by the transport but is inert server-side, so this is what actually
  // carries the session to the auth server.
  const forwardingFetch: typeof fetch = (input, init) => {
    if (!cookieHeader) {
      return baseFetch(input, init)
    }
    const headers = new Headers(init?.headers as HeadersInit | undefined)
    if (!headers.has('cookie')) {
      headers.set('cookie', cookieHeader)
    }
    return baseFetch(input, { ...init, headers })
  }

  const authUrl = baseUrl.replace(/\/$/, '')
  const clientFor = (transport: typeof fetch) =>
    new BackendAuthClient({
      url: baseUrl,
      // The browser client sends the same header; it is what admits the request to the
      // branch, while the forwarded cookie says which user it is.
      headers: { apikey: options.publishableKey },
      fetch: transport,
      // One request's sign-out must never reach another user's client.
      crossTabSync: false,
    })

  // Jars (as X-AmplifyGen3-Session, as stored), then the forwarded cookie. The first request reads
  // no clock (Next.js prerenders); once it is answered, live jars rank ahead of expired ones.
  type Source = {
    fetch: typeof fetch
    jar?: SessionJar
    release?: () => void
    expiresBefore?: number
  }
  const jarSource = ({ jar, release }: RequestJar): Source => {
    const send = tokenModeFetch(baseFetch, jar, authUrl)
    return {
      jar,
      release,
      expiresBefore: jar.sessionExpires(),
      fetch: async (input, init) => {
        try {
          return await send(input, init)
        } finally {
          jar.allowClock()
        }
      },
    }
  }
  // A jar the backend cleared keeps the expiry it had before the request, so a live one still
  // decides alone and an expired one gives way.
  const liveHere = ({ jar, expiresBefore }: Source) => {
    const expires = jar?.sessionToken() === null ? expiresBefore : jar?.sessionExpires()
    return expires === undefined || expires > Date.now()
  }
  const clients = new Map<Source, BackendAuthClient>()
  const clientOf = (source: Source) => {
    let client = clients.get(source)
    if (!client) clients.set(source, (client = clientFor(source.fetch)))
    return client
  }
  type Read<R> = {
    call: (client: BackendAuthClient) => Promise<R>
    found: (result: R) => boolean
    answered: (result: R) => boolean
  }

  // Walks the sources in rank order after the first answer: a live jar decides alone, the
  // forwarded cookie and an expired jar are kept only when they find a session.
  async function settle<R>(
    sources: Source[],
    first: Source,
    firstResult: R,
    { call, found }: Read<R>
  ): Promise<{ source: Source; result: R }> {
    const jars = sources.filter((source) => source.jar)
    const order = [
      ...jars.filter(liveHere),
      ...sources.filter((source) => !source.jar),
      ...jars.filter((source) => !liveHere(source)),
    ]
    let last = { source: first, result: firstResult }
    for (const source of order) {
      if (!source.jar && !cookieHeader && source !== first) continue
      const result = source === first ? firstResult : await call(clientOf(source))
      last = { source, result }
      if (found(result) || (source.jar && liveHere(source))) break
    }
    return last
  }

  const sources: Source[] = [
    ...requestJars(options, baseUrl, false, true).map(jarSource),
    { fetch: forwardingFetch },
  ]
  let choosing: Promise<{ source: Source; result: unknown }> | undefined
  let chosen: Source | undefined
  async function read<R>(request: Read<R>): Promise<R> {
    if (chosen) return request.call(clientOf(chosen))
    const first = sources[0]
    const firstResult = await request.call(clientOf(first))
    // The first answer ends the prerender window, so every jar may now read the clock.
    sources.forEach((source) => source.jar?.allowClock())
    const mine = !choosing
    // Only the picked source's cookie writes reach `setCookies`; a failed pick can be retried.
    choosing ??= settle(sources, first, firstResult, request).then(
      (picked) => {
        if (request.answered(picked.result as R)) {
          picked.source.release?.()
          chosen = picked.source
        } else {
          choosing = undefined
        }
        return picked
      },
      (error: unknown) => {
        choosing = undefined
        throw error
      }
    )
    if (mine) return (await choosing).result as R
    // A pick that failed for another read leaves this read's own answer standing.
    const picked = await choosing.catch(() => undefined)
    if (!picked || picked.source === first) return firstResult
    return request.call(clientOf(picked.source))
  }

  return {
    getSession: () =>
      read({
        call: (c) => c.getSession(),
        found: (r) => r.data.session !== null,
        answered: (r) => r.error === null,
      }),
    getUser: () =>
      read({
        call: (c) => c.getUser(),
        found: (r) => r.data.user !== null,
        answered: (r) => r.error === null,
      }),
  }
}

// ---------------------------------------------------------------------------
// Server-only admin user-management
//
// Cross-user administration (create / list / get / update / delete users) over
// the auth server's `/auth/admin/*` routes, authorized as `service_role`. This is a
// SERVER-ONLY capability: `service_role` bypasses RLS and admits admin operations, so
// it must never be reachable from a browser bundle -- which is why this lives behind
// `/server` (the eslint guardrail forbids a client entry from importing it).
//
// The SigV4 signature grants `service_role`; no key is needed. Against a deployed backend it signs
// as the ambient credential chain by default; against a local backend (`aws amplifygen3 local run`)
// it signs with placeholder credentials, since a local gateway checks only that a request is
// signed. Email-dependent admin flows (invite, generate link) are intentionally not exposed -- they
// are not wired end to end on the backend.
// ---------------------------------------------------------------------------

/** A user record as returned by the admin routes (includes the admin-plugin fields). */
export interface AdminUser {
  id: string
  email?: string
  name?: string
  image?: string | null
  emailVerified?: boolean
  role?: string
  banned?: boolean
  banReason?: string | null
  banExpires?: string | null
  createdAt?: string
  updatedAt?: string
  [key: string]: unknown
}

/** A session record as returned by the admin session routes. */
export interface AdminSession {
  id: string
  token: string
  userId: string
  expiresAt?: string
  createdAt?: string
  updatedAt?: string
  ipAddress?: string | null
  userAgent?: string | null
  impersonatedBy?: string | null
  [key: string]: unknown
}

/** Options for {@link createServerAdmin}. */
export interface ServerAdminOptions {
  /**
   * Base URL of the backend's auth service: the backend's own endpoint plus `/auth`, e.g.
   * `https://<backend>/auth`.
   *
   * Admin requests are SigV4-signed, and a signature covers the host and path it is sent to, so
   * through a proxy that rewrites the path every admin call is refused 401. Against a deployed
   * backend, a `baseUrl` whose path is anything but `/auth` therefore fails each admin call with an {@link AuthError} code
   * `unsignable_base_url` (no HTTP status), and nothing is sent; constructing the admin does not
   * throw. A repeated or trailing slash is ignored.
   */
  baseUrl?: string
  /** Alias for {@link ServerAdminOptions.baseUrl}. */
  url?: string
  /**
   * AWS credentials used to SigV4-sign admin requests. The backend treats every SigV4 caller from
   * the owning account with `amplifygen3:Connect` as `service_role`; the signature, not a key,
   * grants it.
   *
   * When omitted, defaults to the ambient default provider chain
   * ({@link defaultChainCredentialsProvider}). Pass an explicit provider to sign as a specific
   * identity.
   *
   * Against a LOCAL backend (loopback `baseUrl`), requests are signed with fixed placeholder
   * credentials instead, and this option is ignored: a local gateway checks only that a request
   * is signed, so local service code needs no AWS credentials.
   *
   * A failure resolving these credentials or signing the request (no ambient credentials,
   * `@aws-sdk/credential-providers` failing to load, STS denial) surfaces as an `error` result on the
   * admin method — an {@link AuthError} with no HTTP status — not a thrown exception.
   */
  awsCredentialsProvider?: AwsCredentialsProvider
  /**
   * The AWS region to scope admin signatures to: the region the backend runs in. Omitted, it is
   * read off the backend's host, else from `AWS_REGION` / `AWS_DEFAULT_REGION`. Set it when the process's ambient
   * region is not the backend's. Ignored against a LOCAL backend.
   */
  region?: string
  /** Custom `fetch`; defaults to the global. */
  fetch?: typeof fetch
}

/**
 * The server-only admin surface. Every call goes to `/auth/admin/*` as `service_role`, SigV4-signed
 * (with placeholder credentials against a local `aws amplifygen3 local run` backend). Results
 * follow the `{ data, error }` convention used across `@aws-amplifygen3/auth-js`.
 *
 * A method added here must also be added to `SERVER_ADMIN_METHODS` (`lib/admin-methods.ts`), which
 * gives the browser client's throwing `admin` stub the same names; a test fails until it is.
 */
export interface ServerAdmin {
  /** Creates a user. `POST /auth/admin/create-user`. */
  createUser(input: {
    email: string
    password?: string
    name: string
    role?: string
    data?: Record<string, unknown>
  }): Promise<{ data: { user: AdminUser | null }; error: AuthError | null }>
  /**
   * Lists users, a page at a time. `GET /auth/admin/list-users`.
   *
   * `search` filters on `email` or `name`, case-insensitively: `contains` (the default) or
   * `starts_with`, with `value` matched literally (`%` and `_` are not wildcards; at most 256
   * characters). `sortBy` orders by `createdAt`, `email` or `name`, ascending unless
   * `sortDirection` says otherwise. `total` counts the users the search matches, so it tells a
   * caller paging through the results where they end. A value outside these sets comes back as a
   * 400 `error`.
   *
   * Pages are not stable without `sortBy`, and sorting by `name` or `createdAt` can still order
   * ties differently between pages; sort by `email` (unique) to page a search without repeats.
   */
  listUsers(params?: {
    limit?: number
    offset?: number
    search?: { field: 'email' | 'name'; value: string; operator?: 'contains' | 'starts_with' }
    sortBy?: 'createdAt' | 'email' | 'name'
    sortDirection?: 'asc' | 'desc'
  }): Promise<{ data: { users: AdminUser[]; total: number }; error: AuthError | null }>
  /** Gets a user by id. `GET /auth/admin/get-user`. */
  getUser(params: {
    id: string
  }): Promise<{ data: { user: AdminUser | null }; error: AuthError | null }>
  /**
   * Updates a user's profile fields. `POST /auth/admin/update-user`.
   *
   * A new `email` is stored lowercased and unverified (`emailVerified: false`) unless `data` also
   * sets `emailVerified`; re-sending the stored address leaves it as it is.
   *
   * The ban fields (`banned`, `banReason`, `banExpires`) are refused with a 400 `error`: use
   * {@link banUser} and {@link unbanUser}, which also sign the user out.
   */
  updateUser(params: {
    userId: string
    data: Record<string, unknown>
  }): Promise<{ data: { user: AdminUser | null }; error: AuthError | null }>
  /**
   * Deletes a user, with their sessions and sign-in accounts. `POST /auth/admin/remove-user`.
   *
   * When one of your tables still references the user through a foreign key with no ON DELETE
   * action, the backend deletes nothing and returns `error` with status `409` and code
   * `USER_HAS_DEPENDENT_ROWS`, naming the table. Delete or reassign those rows, or declare the
   * foreign key with `on delete cascade` or `on delete set null`, then delete the user again.
   */
  deleteUser(params: {
    userId: string
  }): Promise<{ data: { success: boolean }; error: AuthError | null }>
  /**
   * Sets a user's password WITHOUT their current one — the operator's break-glass reset.
   * `POST /auth/admin/set-user-password`.
   *
   * Distinct from the two first-person paths, which both require something only the user has:
   * `changePassword` needs the current password, and `resetPassword` needs a token delivered to
   * their mailbox. This one needs neither, which is exactly why it is service-key-only.
   *
   * The user's existing sessions are NOT revoked — a reset is not by itself evidence of
   * compromise, and signing someone out of every device is not something the caller can undo.
   * When resetting a password you believe was stolen, follow with {@link revokeUserSessions}.
   *
   * The password must satisfy the backend's configured length policy (BetterAuth's
   * `emailAndPassword.minPasswordLength`/`maxPasswordLength`, 8/128 by default) — the same bound
   * sign-up and `changePassword` enforce; a violation comes back as a 400 `error`.
   *
   * Works for a user with no password yet (created without one, or OAuth-only): it seats a
   * `credential` account for them, enabling password sign-in.
   */
  setUserPassword(params: {
    userId: string
    newPassword: string
  }): Promise<{ data: { success: boolean }; error: AuthError | null }>
  /** Lists EVERY session across all users (paginated). `GET /auth/admin/list-sessions`. */
  listSessions(params?: {
    limit?: number
    offset?: number
  }): Promise<{ data: { sessions: AdminSession[]; total: number }; error: AuthError | null }>
  /**
   * Lists one user's sessions, a page at a time. `GET /auth/admin/list-user-sessions`.
   *
   * `limit` (0 to 1000) and `offset` (0 to 1,000,000) choose the page, in session id order.
   * Without `limit` a page holds at most 100 sessions. A value that is not a whole number in range
   * comes back as a 400 `error`. `total` counts all of the user's sessions, so a page that ends
   * short of it (`offset + sessions.length < total`) tells you there are more. A session past its
   * `expiresAt` that the backend still stores is listed too.
   *
   * An auth server that predates paging ignores `limit` and `offset`, returns its default page in
   * no set order, and sends no `total`. `total` is then absent, since it is only ever the backend's
   * own count. Read a missing `total` as a server that cannot page: a later `offset` returns the
   * same sessions again, so stop there.
   */
  listUserSessions(params: {
    userId: string
    limit?: number
    offset?: number
  }): Promise<{ data: { sessions: AdminSession[]; total?: number }; error: AuthError | null }>
  /** Revokes all of a user's sessions (signs them out everywhere). `POST /auth/admin/revoke-user-sessions`. */
  revokeUserSessions(params: {
    userId: string
  }): Promise<{ data: { success: boolean }; error: AuthError | null }>
  /** Revokes a single session by its token. `POST /auth/admin/revoke-session`. */
  revokeSession(params: {
    token: string
  }): Promise<{ data: { success: boolean }; error: AuthError | null }>
  /**
   * Bans a user until {@link unbanUser}. `POST /auth/admin/ban-user`.
   *
   * Every sign-in the user tries afterwards (password, emailed link or code, OAuth) is refused
   * with `403` code `BANNED_USER`, and the ban also signs them out: all of their sessions end and
   * their OAuth-provider tokens are revoked, long-lived `offline_access` refresh tokens included.
   * A JWT they already hold stops working once its session is gone: a deployed backend refuses it
   * within 30 seconds, as after {@link revokeUserSessions}; the local backend accepts it until it
   * expires.
   *
   * A ban has no expiry. `reason` is an operator note, stored as `banReason` (null when omitted)
   * and returned by the admin reads; the user never sees it. They see the auth server's fixed
   * banned-user message instead. At most 1024 characters; an unknown `userId` is a 404 `error`.
   */
  banUser(params: {
    userId: string
    reason?: string
  }): Promise<{ data: { user: AdminUser | null }; error: AuthError | null }>
  /** Lifts a ban, so the user can sign in again. `POST /auth/admin/unban-user`. */
  unbanUser(params: {
    userId: string
  }): Promise<{ data: { user: AdminUser | null }; error: AuthError | null }>
}

/**
 * Creates a {@link ServerAdmin} bound to a backend's auth service.
 *
 * @example Node.js / Lambda / ECS
 * ```ts
 * import { createServerAdmin } from '@aws-amplifygen3/auth-js/server'
 *
 * // Requests are SigV4-signed with the ambient credential chain by default; the signature is
 * // what grants service_role, so no key is needed. Pass awsCredentialsProvider to sign as a
 * // specific identity instead.
 * const admin = createServerAdmin({ baseUrl: 'https://<backend>/auth' })
 * const { data, error } = await admin.createUser({ email, password, name: 'Ada' })
 * ```
 *
 * @param options See {@link ServerAdminOptions}.
 */
export function createServerAdmin(options: ServerAdminOptions): ServerAdmin {
  const baseUrl = options.baseUrl ?? options.url
  if (!baseUrl) {
    throw new Error('createServerAdmin requires a baseUrl (or url).')
  }
  const doFetch = resolveFetch(options.fetch)

  // `secretKey` was removed: service_role is the SigV4 signature, locally as on a deployed
  // backend. Refuse it by name so a JavaScript caller learns that, rather than silently dropping it.
  if ((options as { secretKey?: unknown }).secretKey !== undefined) {
    throw new Error(
      'createServerAdmin: `secretKey` was removed. Admin requests are SigV4-signed, and the ' +
        'signature grants service_role; omit `secretKey`.'
    )
  }

  const parsedBase = new URL(baseUrl)
  assertSecureTransport(parsedBase, 'baseUrl')
  // Sent under the collapsed path, so `${url}/` + `/auth` reaches `/auth` rather than `//auth`.
  const authBase = `${parsedBase.origin}${backendPath(parsedBase)}`
  const adminBase = `${authBase}/admin`

  // Resolve the signer ONCE, off the URL (the same local-vs-remote split `resolveCredentials`
  // makes for `createClient`): a LOCAL backend (loopback baseUrl) signs with placeholder
  // credentials, since a local gateway checks only that the request is signed; a DEPLOYED backend
  // signs with the explicit provider, else the ambient identity.
  const local = isLocalMode(parsedBase)
  const authScheme = local
    ? sigV4Scheme({
        credentialsProvider: localPlaceholderCredentialsProvider,
        region: LOCAL_SIGNING_REGION,
      })
    : sigV4Scheme({
        credentialsProvider:
          options.awsCredentialsProvider ?? defaultChainCredentialsProvider('createServerAdmin'),
        region: options.region,
      })
  // A deployed signature cannot survive a base path other than /auth (signedBaseUrlRefusal).
  // Reported by each call
  // (adminRequest), so constructing the admin from such a URL never throws.
  const unsignable = local
    ? null
    : signedBaseUrlRefusal(new URL(authBase), { rootPath: '/auth', label: 'baseUrl' })

  /**
   * Issues a service-role-authorized (SigV4-signed) request to an `/auth/admin/*` route. On a
   * non-2xx response throws an {@link AuthError} carrying the status and the server's message.
   */
  async function adminRequest(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>
  ): Promise<unknown> {
    if (unsignable) throw new AuthError(unsignable, undefined, 'unsignable_base_url')
    const url = `${adminBase}${path}`
    const serialized = body !== undefined ? JSON.stringify(body) : undefined
    const headers = new Headers()
    if (serialized !== undefined) {
      headers.set('content-type', 'application/json')
    }
    let response: Response
    // Sign + send through the shared transport (which adds SDK retry). The signature is what
    // grants service_role.
    try {
      response = (
        await sendSigned({
          input: url,
          init: { method, body: serialized },
          headers,
          authScheme,
          fetch: doFetch,
        })
      ).response
    } catch (e) {
      // A pre-response failure (credentials cannot be resolved -- no ambient creds, the AWS SDK
      // failing to load, STS denial -- or a transport error) throws a plain Error out of the
      // signer/transport. Re-shape it as an AuthError (no HTTP status) so it flows through each
      // method's `{ data, error }` mapping instead of a raw throw that breaks the convention.
      if (e instanceof AuthError) throw e
      throw new AuthError(
        `admin request could not be signed/sent (SigV4 credentials or transport failed): ${
          e instanceof Error ? e.message : String(e)
        }`,
        undefined,
        'signing_failed'
      )
    }
    const parsed = await parseResponseBody(response)
    if (!response.ok) {
      const message =
        (parsed as { error?: string; message?: string } | null)?.error ??
        (parsed as { message?: string } | null)?.message ??
        (typeof parsed === 'string' && parsed
          ? parsed
          : `admin request failed (${response.status})`)
      // The auth server's admin routes answer a caller-actionable refusal with a `code`, such as
      // remove-user's 409 `USER_HAS_DEPENDENT_ROWS`; pass it through so callers can branch on it.
      const code = (parsed as { code?: unknown } | null)?.code
      throw new AuthError(
        message,
        response.status,
        typeof code === 'string' && code ? code : undefined,
        undefined,
        response.headers.get('x-request-id') || undefined
      )
    }
    return parsed
  }

  /** Builds a query string from defined params only. */
  const qs = (params: Record<string, unknown>): string => {
    const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
    return entries.length
      ? `?${entries.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')}`
      : ''
  }

  return {
    createUser: async (input) => {
      try {
        const body = (await adminRequest('POST', '/create-user', { ...input })) as {
          user?: AdminUser
        } | null
        return { data: { user: body?.user ?? null }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { user: null }, error }
        }
        throw error
      }
    },
    listUsers: async (params) => {
      try {
        const query = qs({
          limit: params?.limit,
          offset: params?.offset,
          searchField: params?.search?.field,
          searchValue: params?.search?.value,
          searchOperator: params?.search?.operator,
          sortBy: params?.sortBy,
          sortDirection: params?.sortDirection,
        })
        const body = (await adminRequest('GET', `/list-users${query}`)) as {
          users?: AdminUser[]
          total?: number
        } | null
        return {
          data: { users: body?.users ?? [], total: body?.total ?? 0 },
          error: null,
        }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { users: [], total: 0 }, error }
        }
        throw error
      }
    },
    getUser: async (params) => {
      try {
        const body = (await adminRequest('GET', `/get-user${qs({ id: params.id })}`)) as {
          user?: AdminUser
        } | null
        return { data: { user: body?.user ?? null }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { user: null }, error }
        }
        throw error
      }
    },
    updateUser: async (params) => {
      try {
        const body = (await adminRequest('POST', '/update-user', {
          userId: params.userId,
          data: params.data,
        })) as { user?: AdminUser } | null
        return { data: { user: body?.user ?? null }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { user: null }, error }
        }
        throw error
      }
    },
    deleteUser: async (params) => {
      try {
        await adminRequest('POST', '/remove-user', { userId: params.userId })
        return { data: { success: true }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { success: false }, error }
        }
        throw error
      }
    },
    setUserPassword: async (params) => {
      try {
        await adminRequest('POST', '/set-user-password', {
          userId: params.userId,
          newPassword: params.newPassword,
        })
        return { data: { success: true }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { success: false }, error }
        }
        throw error
      }
    },
    listSessions: async (params) => {
      try {
        const body = (await adminRequest('GET', `/list-sessions${qs({ ...params })}`)) as {
          sessions?: AdminSession[]
          total?: number
        } | null
        return {
          data: { sessions: body?.sessions ?? [], total: body?.total ?? 0 },
          error: null,
        }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { sessions: [], total: 0 }, error }
        }
        throw error
      }
    },
    listUserSessions: async (params) => {
      try {
        const query = qs({ userId: params.userId, limit: params.limit, offset: params.offset })
        const body = (await adminRequest('GET', `/list-user-sessions${query}`)) as {
          sessions?: AdminSession[]
          total?: unknown
        } | null
        const total = body?.total
        return {
          data: {
            sessions: body?.sessions ?? [],
            ...(typeof total === 'number' && { total }),
          },
          error: null,
        }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { sessions: [] }, error }
        }
        throw error
      }
    },
    revokeUserSessions: async (params) => {
      try {
        await adminRequest('POST', '/revoke-user-sessions', { userId: params.userId })
        return { data: { success: true }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { success: false }, error }
        }
        throw error
      }
    },
    revokeSession: async (params) => {
      try {
        await adminRequest('POST', '/revoke-session', { token: params.token })
        return { data: { success: true }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { success: false }, error }
        }
        throw error
      }
    },
    banUser: async (params) => {
      try {
        const body = (await adminRequest('POST', '/ban-user', {
          userId: params.userId,
          ...(params.reason !== undefined && { banReason: params.reason }),
        })) as { user?: AdminUser } | null
        return { data: { user: body?.user ?? null }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { user: null }, error }
        }
        throw error
      }
    },
    unbanUser: async (params) => {
      try {
        const body = (await adminRequest('POST', '/unban-user', { userId: params.userId })) as {
          user?: AdminUser
        } | null
        return { data: { user: body?.user ?? null }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { user: null }, error }
        }
        throw error
      }
    },
  }
}

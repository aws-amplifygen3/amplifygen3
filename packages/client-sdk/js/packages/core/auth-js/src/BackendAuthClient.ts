import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser'
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import { startAuthentication as browserStartAuthentication } from '@simplewebauthn/browser'
import { startRegistration as browserStartRegistration } from '@simplewebauthn/browser'
import { WebAuthnError } from '@simplewebauthn/browser'

import { asIsoString } from './lib/better-auth-client'
import { type BetterAuthClient } from './lib/better-auth-client'
import { type BetterAuthResult } from './lib/better-auth-client'
import { buildBetterAuthClient } from './lib/better-auth-client'
import { normalizeRevivedDates } from './lib/better-auth-client'
import { resolveAuthHeaders } from './lib/better-auth-client'
import { unwrap } from './lib/better-auth-client'
import { AuthError } from './lib/errors'
import { AuthInvalidCredentialsError } from './lib/errors'
import { AuthPluginNotEnabledError } from './lib/errors'
import { AuthSessionMissingError } from './lib/errors'
import { decodeJWT } from './lib/helpers'
import { withDefaultLocale } from './lib/locale'
import { withoutConfiguredLocale } from './lib/locale'
import { navigate } from './lib/navigate'
import { adoptLocalStorageJar } from './lib/token-mode'
import { challengeOf } from './lib/token-mode'
import { CODE_CHALLENGE_HEADER } from './lib/token-mode'
import { codeOf } from './lib/token-mode'
import { createVerifier } from './lib/token-mode'
import { defaultAuthMode } from './lib/token-mode'
import { deleteCodes } from './lib/token-mode'
import { deleteLandingParams } from './lib/token-mode'
import { LANDING_PARAMS } from './lib/token-mode'
import { markCallbackURL } from './lib/token-mode'
import { MemoryStorage } from './lib/token-mode'
import { onwardOf } from './lib/token-mode'
import { resolveStorage } from './lib/token-mode'
import { RESUME_FIELD } from './lib/token-mode'
import { resumeOf } from './lib/token-mode'
import { returnTargetOf } from './lib/token-mode'
import { rootLandingURI } from './lib/token-mode'
import { SessionJar } from './lib/token-mode'
import { SET_SESSION_HEADER } from './lib/token-mode'
import { setSessionOf } from './lib/token-mode'
import { type SetSessionProbe } from './lib/token-mode'
import { setSessionProbe } from './lib/token-mode'
import { stateCookieLines } from './lib/token-mode'
import { type StorageLike } from './lib/token-mode'
import { survivesLoad } from './lib/token-mode'
import { tokenModeFetch } from './lib/token-mode'
import type { AuthChangeEvent } from './lib/types'
import type { AuthMethods } from './lib/types'
import type { BackendAuthClientOptions } from './lib/types'
import type { Passkey } from './lib/types'
import type { PasskeyApi } from './lib/types'
import type { PasswordSignInData } from './lib/types'
import type { Session } from './lib/types'
import type { Subscription } from './lib/types'
import type { TwoFactorApi } from './lib/types'
import type { TwoFactorMethod } from './lib/types'
import type { User } from './lib/types'
import type { UserAccount } from './lib/types'
import type { UserSession } from './lib/types'

/** A first-factor sign-in reply that stopped at the second factor (BetterAuth's two-factor challenge). */
interface TwoFactorReply {
  twoFactorRedirect?: boolean
  twoFactorMethods?: TwoFactorMethod[]
}

/** What {@link BackendAuthClient.getRedirectResult} reports. */
type RedirectResult = { data: PasswordSignInData | null; error: AuthError | null }

/** No redirect result: the page did not load from a sign-in that left the app something to do. */
const NO_REDIRECT_RESULT: RedirectResult = { data: null, error: null }

/** The data of a sign-in waiting on its second factor: no session, and the factors to finish with. */
function twoFactorStep(methods: TwoFactorMethod[] | undefined): PasswordSignInData {
  return { user: null, session: null, twoFactorRedirect: true, twoFactorMethods: methods ?? [] }
}

/**
 * The `error`, and the parameter listing the second factors left, that the backend's auth server
 * adds to an emailed link's return address when the link stopped at the second factor.
 */
const TWO_FACTOR_REQUIRED = 'TWO_FACTOR_REQUIRED'
const TWO_FACTOR_METHODS_PARAM = 'two_factor_methods'

/** An emailed link's second-step landing: the factors it listed, and the address it left once read. */
interface TwoFactorLanding {
  methods: TwoFactorMethod[]
  at: string
  /** The backends (a client's `url`) a client on the page has since signed in to: done or moot there. */
  settled: Set<string>
}

/**
 * The landing this page loaded with. The first client created on the page reads it from the address
 * bar and removes the markers, so it is kept here for every client created after it on the same
 * address.
 */
let pageLanding: TwoFactorLanding | null = null

/**
 * The landing of a page that loaded from an emailed (magic) link that stopped at the second
 * factor, read from the address bar and then removed from it, or the one an earlier client on this
 * page read; null for any other page, whose own `error` is left for the app.
 */
function readTwoFactorLanding(): TwoFactorLanding | null {
  const page = new URL(window.location.href)
  if (page.searchParams.get('error') !== TWO_FACTOR_REQUIRED) return pageLanding?.at === page.href ? pageLanding : null
  const methods = (page.searchParams.get(TWO_FACTOR_METHODS_PARAM) ?? '')
    .split(',')
    .filter((m): m is TwoFactorMethod => m === 'totp' || m === 'otp')
  const left = stripRedirectParams((url) => {
    url.searchParams.delete('error')
    url.searchParams.delete(TWO_FACTOR_METHODS_PARAM)
  })
  // Markers a refused address rewrite left in place are the landing an earlier client read.
  const same = pageLanding?.at === left.href && pageLanding.methods.join() === methods.join()
  if (!same) pageLanding = { methods, at: left.href, settled: new Set() }
  return pageLanding
}

/**
 * What a landing tells the app. In cookie mode the step can be finished here: the browser holds the
 * challenge cookie the link set. In token mode it cannot, since that cookie is the browser's and
 * not in the client's jar, and neither can a step with no factor listed: both are an error that
 * says to sign in another way (in token mode an emailed code's second step travels in the jar).
 */
function twoFactorLandingResult({ methods }: TwoFactorLanding, tokenMode: boolean): RedirectResult {
  if (methods.length > 0 && !tokenMode) return { data: twoFactorStep(methods), error: null }
  const message = tokenMode
    ? 'This sign-in needs its second step, which an emailed link cannot bring back to this app. Sign in with your password or an emailed code instead.'
    : 'This account uses two-step verification. Sign in with your password.'
  return { data: null, error: new AuthError(message, 403, TWO_FACTOR_REQUIRED) }
}

/** Remove a redirect sign-in's code, resume handle and `LANDING_PARAMS` from `url`. */
function deleteRedirectParams(url: URL): void {
  deleteCodes(url)
  deleteLandingParams(url)
}

/**
 * Remove the page's redirect sign-in parameters from the address bar (`remove`: by default the
 * code, the resume handle and the `LANDING_PARAMS`); returns the page's URL without them.
 * A browser that refuses the rewrite gets a warning, and the URL is still returned.
 */
function stripRedirectParams(remove: (url: URL) => void = deleteRedirectParams): URL {
  const url = new URL(window.location.href)
  remove(url)
  try {
    window.history.replaceState(window.history.state, '', url.toString())
  } catch (e) {
    console.warn('@aws-amplifygen3/auth-js: could not remove the sign-in code from the address bar', e)
  }
  return url
}

/**
 * Put `to` in the address bar without loading it, for a jar a page load would empty
 * (`sessionStore: 'memory'`): the session stays in memory, and the app reads the page the sign-in
 * asked for from the address. The client does it as it is created, before the sign-in completes,
 * so a router that mounts after the client, and every `SIGNED_IN` listener, sees that page. It
 * fires no `popstate`: a router that treats one as a history traversal (Next.js's App Router
 * reloads on one it did not make) would load the page and empty the jar. Only a same-origin target
 * can be shown; a browser that refuses the rewrite keeps the current address.
 */
function showWithoutLoad(to: URL): void {
  if (to.origin !== window.location.origin) return
  try {
    window.history.replaceState(window.history.state, '', to.href)
  } catch (e) {
    console.warn('@aws-amplifygen3/auth-js: could not show the return path in the address bar', e)
  }
}

/**
 * Leave a token-mode landing that brought no code (an emailed verification link signs nobody
 * in): its parameters off the address bar, then on to its return path with the landing's `error`
 * if it carries one (`onwardOf`). Nothing was spent, so a page load loses nothing, whatever the jar.
 * Returns whether the page is leaving.
 */
function goOnWithoutCode(page: URL): boolean {
  const back = onwardOf(page)
  const here = stripRedirectParams()
  if (back === null || back.href === here.href) return false
  navigate(back.href)
  return true
}

/** Which OAuth start a kept flow came from: a link resumes into the session the client already has. */
type OAuthFlowKind = 'sign-in' | 'link'

/** What an OAuth start keeps beside the PKCE verifier until its resume (`<storageKey>:oauth-flow`). */
interface StoredOAuthFlow {
  kind: OAuthFlowKind
  /** The flow's state cookie, as a set-session value. */
  stateLines: string
}

/** Shape returned by `GET /auth/token`. */
interface TokenResponse {
  token: string
}

/**
 * Shape returned by `GET /auth/get-session`.
 *
 * Timestamps are `string | Date` because better-auth's response parser revives
 * ISO-8601 strings into `Date`s; {@link BackendAuthClient} normalizes them back to
 * strings before they reach the public {@link User} type.
 */
interface GetSessionResponse {
  session?: { id?: string; expiresAt?: string | Date; userId?: string } | null
  user?: {
    id: string
    email?: string
    name?: string
    image?: string | null
    emailVerified?: boolean
    twoFactorEnabled?: boolean
    createdAt?: string | Date
    updatedAt?: string | Date
  } | null
}

/**
 * How long after a sign-in starts (sign-up, a password, email code, passkey or two-factor
 * sign-in, a `amplifygen3_code` exchange, a refresh) session reads stop waiting for it and read the
 * session as is.
 */
export const PENDING_SIGN_IN_WAIT_MS = 10_000

/** How a `token_mode_unsupported` message opens, by what the call that lost its cookies did. */
const TOKEN_MODE_LEADS = {
  session: 'Signed in, but the backend did not return the session',
  account: 'The account was created, but the backend did not return its session',
  step: "The backend did not return the cookie this sign-in's next step needs",
} as const

/** The auth events one tab announces to the others ({@link BackendAuthClientOptions.crossTabSync}). */
const PEER_EVENTS: ReadonlySet<AuthChangeEvent> = new Set<AuthChangeEvent>([
  'SIGNED_IN',
  'SIGNED_OUT',
  'USER_UPDATED',
])

/**
 * Client for the backend's authentication service.
 *
 * This is a **thin Supabase-idiom facade over the real
 * [better-auth](https://better-auth.com) client** (the `better-auth` npm package,
 * pinned to the exact version the backend's auth server runs). Every request is issued
 * by that upstream client, which owns the request paths, `credentials: 'include'`,
 * response parsing, and the `{ data, error }` envelope. What this class adds is the
 * Supabase-shaped method surface (`signInWithPassword`, `getSession`,
 * `onAuthStateChange`, …), the `Session`/`User` projection, the cached-session
 * bookkeeping, and the {@link AuthPluginNotEnabledError} diagnostics for surfaces
 * the backend cannot serve. The session-lifecycle calls use upstream's named actions
 * (`signIn.email`, `signUp.email`, `getSession`, `signOut`, `token`, `jwks`) so its
 * session signal and cross-tab broadcast fire; the remaining account and plugin
 * routes go through upstream's `$fetch` on the same configured transport.
 *
 * The backend runs BetterAuth, and its session model differs from the access/refresh
 * token pair the supabase-js method names suggest:
 *
 * - Signing in establishes an **HTTP-only cookie session** (`__Host-amplifygen3.session_token`
 *   on a deployed backend, `amplifygen3.session_token` locally). The cookie is the durable
 *   credential; the browser stores and sends it, not this SDK.
 * - A short-lived **JWT** is minted on demand by `GET /auth/token`, which exchanges
 *   the cookie for a bearer token. That JWT is what `/rest` consumes.
 * - There is **no refresh token and no refresh grant.** "Refreshing" means asking
 *   `/auth/token` for another JWT, which succeeds for as long as the cookie session
 *   is valid. Consequently there is no `refresh_token` to persist and no
 *   auto-refresh ticker racing an expiry timestamp.
 *
 * Because the cookie is HTTP-only, `credentials: 'include'` is required on every
 * request for the browser to attach it. Cross-origin callers must therefore be
 * listed in the auth server's `trustedOrigins`.
 *
 * The JWT carries `{ sub, email, name, role: 'authenticated' }`. The gateway maps a
 * request with no token to the `anon` role and a SigV4-signed request (AWS credentials,
 * not a token) to `service_role`; neither is obtained through this client.
 *
 * `createClient(...).auth` (from `@aws-amplifygen3/backend-client-js`) and `createAuthClient`
 * (from `@aws-amplifygen3/auth-js/client`) are NOT this class: they return the better-auth-idiom
 * `AuthClientApi`, which delegates to this class but takes one object argument per call, with
 * better-auth's names. Calling one surface's signature on the other is a type error:
 *
 * - `resetPasswordForEmail(email, { redirectTo })` here is
 *   `requestPasswordReset({ email, redirectTo })` on `backend.auth`.
 * - `resendVerificationEmail(email, { callbackURL })` here is
 *   `resendVerificationEmail({ email, callbackURL })` on `backend.auth`.
 *
 * @example Sign up, sign in, and query with the session
 * ```ts
 * const { error } = await client.signUp({ email, password, name: 'Ada' })
 * await client.signInWithPassword({ email, password })
 * const { data } = await client.getSession()
 * // data.session.access_token is a fresh JWT from GET /auth/token
 * ```
 */
export default class BackendAuthClient {
  protected url: string

  /**
   * The headers this client was configured with, merged over the SDK defaults.
   *
   * They are handed to the better-auth client, which is what actually puts them on
   * each request; this field is the record of what was configured. `@aws-amplifygen3/backend-client-js`
   * asserts against it to pin the auth-header scheme it composes — notably that the
   * branch `apikey` rides here and no `Authorization` does.
   */
  protected headers: { [key: string]: string }

  /** Names the cross-tab channel ({@link BackendAuthClientOptions.storageKey}). */
  protected storageKey: string

  /**
   * In token mode (a browser, unless `authMode: 'cookie'`), the backend's auth cookies this client
   * keeps itself and sends in `X-AmplifyGen3-Session`; null in cookie mode. See `lib/token-mode.ts`.
   */
  protected readonly sessionJar: SessionJar | null = null

  /** A `?amplifygen3_code=` exchange started at construction, which session reads wait for. */
  private redirectExchange: Promise<void> | null = null

  /**
   * The landing this page loaded with, read at construction, and what it left the app to do
   * ({@link getRedirectResult}) in this client's mode: it holds while the page still has it.
   */
  private landing: { from: TwoFactorLanding; result: RedirectResult } | null = null

  /**
   * Where the PKCE verifier waits for the redirect back in token mode: `localStorage`, shared by
   * the app's tabs and kept across the navigation, whatever `sessionStore` is.
   */
  private pkceStore: StorageLike = new MemoryStorage()
  /** The token-mode jar's store; null in cookie mode. */
  private jarStore: StorageLike | null = null
  /**
   * Whether the jar outlives a page load (false for `memory`, a Web Storage that fell back to it,
   * or a custom store that switched to memory mid-page). Read at use time for that last case.
   */
  private get jarSurvivesLoad(): boolean {
    return this.jarStore !== null && survivesLoad(this.jarStore)
  }

  /**
   * The upstream better-auth client every request goes through. This SDK does not
   * re-derive BetterAuth's paths, cookie handling, or response envelope — this is
   * the real npm package, pinned to the auth server's version.
   */
  protected readonly betterAuth: BetterAuthClient

  /**
   * The in-memory session. Treated as a cache over the cookie session, never as the
   * source of truth: `getSession()` will re-derive it from the server when empty.
   */
  protected currentSession: Session | null = null

  /**
   * The sessions whose user is the server's record from `GET /auth/get-session`, rather than one
   * derived from JWT claims after that read failed (see {@link _readSession}).
   */
  private readonly serverUserSessions = new WeakSet<Session>()

  /**
   * The sign-ins and token exchanges in flight (see {@link _establish}). {@link getSession} waits
   * for them, so a data request made mid-sign-in carries the new JWT instead of going out as
   * `anon`. Each entry settles once its session is cached, before any listener is notified.
   */
  private pendingSignIns = new Set<Promise<void>>()

  /**
   * Counts changes to {@link currentSession}. A cookie read that started before a change must
   * not overwrite it with what it saw (see {@link _sharedSessionRead}).
   */
  private sessionVersion = 0

  /** {@link getSession}'s cookie read in flight, shared so concurrent reads make one exchange. */
  private sessionRead: Promise<Session | null> | null = null

  /**
   * The cross-tab channel ({@link BackendAuthClientOptions.crossTabSync}), or null outside a
   * browser or when disabled.
   */
  private authChannel: BroadcastChannel | null = null

  private stateChangeListeners: Map<
    string,
    (event: AuthChangeEvent, session: Session | null) => void | Promise<void>
  > = new Map()
  private listenerId = 0

  constructor(options: BackendAuthClientOptions) {
    if (!options.url) {
      throw new Error('BackendAuthClient requires a url.')
    }
    this.url = options.url.replace(/\/$/, '')
    this.headers = withoutConfiguredLocale(resolveAuthHeaders(options.headers), options.locale)
    this.storageKey = options.storageKey ?? 'backend-auth-token'
    // Token mode by default in a browser whose backend is on another host: that backend's session
    // cookie is third-party to the page, which browsers drop or block, so the client keeps the
    // cookies itself. A backend on the page's own host keeps its cookie, so it gets cookie mode.
    const inBrowser = typeof window !== 'undefined' && typeof document !== 'undefined'
    const tokenMode =
      (options.authMode ?? defaultAuthMode(this.url, inBrowser ? window.location.href : undefined)) === 'token'
    let transport = options.fetch
    if (tokenMode) {
      const jarStore = resolveStorage(options.sessionStore)
      this.jarStore = jarStore
      adoptLocalStorageJar(jarStore, `${this.storageKey}:session`)
      this.sessionJar = new SessionJar(jarStore, `${this.storageKey}:session`)
      this.pkceStore = resolveStorage('localStorage')
      const base = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
      transport = tokenModeFetch(base, this.sessionJar, this.url)
    }
    // The locale is added as each request is sent, unless the request names one itself
    // (lib/locale.ts `withDefaultLocale`).
    if (options.locale !== undefined) {
      transport = withDefaultLocale(transport ?? ((input, init) => globalThis.fetch(input, init)), options.locale)
    }
    this.betterAuth = buildBetterAuthClient({
      url: this.url,
      headers: this.headers,
      fetch: transport,
    })
    let leaving = false
    if (tokenMode && inBrowser) {
      const page = new URL(window.location.href)
      const handle = resumeOf(page)
      const code = codeOf(page)
      if (handle) this.redirectExchange = this._startRedirectExchange((cached) => this._resumeRedirect(handle, cached))
      else if (code) this.redirectExchange = this._startRedirectExchange((cached) => this._exchangeRedirectCode(code, cached))
      else if (LANDING_PARAMS.some((name) => page.searchParams.has(name))) leaving = goOnWithoutCode(page)
    }
    // A token-mode landing that brought no code goes on to its return path with its `error`, and
    // is read there.
    const landing = inBrowser && !leaving ? readTwoFactorLanding() : null
    if (landing) this.landing = { from: landing, result: twoFactorLandingResult(landing, tokenMode) }
    // The JWT is held in memory only, never written to storage. The session (the backend's cookie,
    // or in token mode the jar) is the durable credential and the JWT is re-minted from it on
    // demand (GET /auth/token), so a JWT at rest would only expose a token to XSS for no gain.
    if (
      (options.crossTabSync ?? true) &&
      typeof window !== 'undefined' &&
      typeof BroadcastChannel === 'function'
    ) {
      this.authChannel = new BroadcastChannel(`backend-auth:${this.storageKey}`)
      this.authChannel.onmessage = (message) => {
        void this._onPeerAuthEvent(message.data)
      }
      // Node's BroadcastChannel (a test runner's `window` shim) would otherwise hold the
      // process open; a browser's has no `unref` and needs none.
      ;(this.authChannel as { unref?: () => void }).unref?.()
    }
  }

  /**
   * Closes the cross-tab channel, so this client stops reacting to (and announcing)
   * other tabs' auth events and can be garbage-collected. Call it when discarding a
   * browser client; the client otherwise keeps working, tab-local. Idempotent.
   */
  close(): void {
    this.authChannel?.close()
    this.authChannel = null
  }

  /**
   * Registers a new user with an email and password.
   *
   * Maps to `POST /auth/sign-up/email`. BetterAuth signs the user in as part of
   * sign-up, so a successful call also establishes the cookie session.
   *
   * @param credentials.email The user's email address.
   * @param credentials.password The user's password. Length bounds are enforced
   * server-side by the backend's auth settings (`backend.auth` in `amplify.jsonc`).
   * @param credentials.name Optional display name. The backend requires a name, so this
   * client sends the email's local part when it is omitted; a raw
   * `POST /auth/sign-up/email` without one is refused.
   * @param credentials.callbackURL Where the emailed verification link sends the user after
   * the server verifies the address. Must be a trusted origin: the server refuses any other
   * URL with `INVALID_CALLBACK_URL` and creates no account. The link is only emailed when the
   * backend's auth config sets `requireEmailVerification` or `sendOnSignUp`. Without it, the
   * link ends on the backend's own confirmation page.
   */
  async signUp(credentials: {
    email: string
    password: string
    name?: string
    callbackURL?: string
  }): Promise<{
    data: { user: User | null; session: Session | null }
    error: AuthError | null
  }> {
    try {
      const { email, password } = credentials
      if (!email || !password) {
        throw new AuthInvalidCredentialsError('An email and password are required to sign up.')
      }
      // Marked in token mode, like resendVerificationEmail's. Unlike there, an absent one is not
      // replaced by the current page, which here is the sign-up form: the link then ends on the
      // backend's confirmation page.
      const callbackURL = credentials.callbackURL
        ? this._redirectBackURL(credentials.callbackURL)
        : undefined

      const session = await this._establish(async () => {
        const probe = setSessionProbe()
        const created = unwrap(
          (await this.betterAuth.signUp.email({
            email,
            password,
            name: credentials.name ?? email.split('@')[0],
            ...(callbackURL ? { callbackURL } : {}),
            fetchOptions: { onResponse: probe.onResponse },
          })) as BetterAuthResult<{ token?: string | null }>
        )
        // A sign-up that waits for email verification creates no session (`token` null).
        if (created?.token) this._requireTokenModeSession(probe, 'account')
        // Sign-up establishes the cookie session, so a JWT is already obtainable.
        return this._remint()
      })
      if (session) {
        await this._notify('SIGNED_IN', session)
      }
      return { data: { user: session?.user ?? null, session }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { user: null, session: null }, error }
      }
      throw error
    }
  }

  /**
   * Signs in an existing user with an email and password.
   *
   * Maps to `POST /auth/sign-in/email`, which sets the session cookie, followed by
   * `GET /auth/token` to mint the JWT the data API consumes.
   */
  async signInWithPassword(credentials: { email: string; password: string }): Promise<{
    data: PasswordSignInData
    error: AuthError | null
  }> {
    try {
      const { email, password } = credentials
      if (!email || !password) {
        throw new AuthInvalidCredentialsError('An email and password are required to sign in.')
      }

      const { step, session } = await this._firstFactor(async (probe) =>
        unwrap(
          (await this.betterAuth.signIn.email({
            email,
            password,
            fetchOptions: { onResponse: probe.onResponse },
          })) as BetterAuthResult<TwoFactorReply>
        )
      )
      // The password was right, but this user has two-factor on: BetterAuth set its two-factor
      // cookie instead of a session. Not an error -- the caller finishes with a twoFactor.verify*
      // call, which mints the session.
      if (step) return { data: step, error: null }

      if (!session) {
        // The sign-in call succeeded but no JWT could be minted. Treated as a
        // failure rather than a silent signed-out state, which would be misleading.
        throw new AuthSessionMissingError()
      }
      await this._notify('SIGNED_IN', session)
      return { data: { user: session.user, session }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { user: null, session: null }, error }
      }
      throw error
    }
  }

  /**
   * Sends a sign-in one-time password to an email address.
   *
   * Maps to `POST /auth/email-otp/send-verification-otp` (`type: 'sign-in'`); the server's
   * `emailOTP.sendVerificationOTP` hook delivers the code. Complete sign-in with {@link verifyOtp}.
   * SMS/phone OTP (the `phone-number` plugin) is not enabled on the backend.
   */
  async signInWithOtp(credentials: { email?: string; phone?: string }): Promise<{
    data: Record<string, unknown> | null
    error: AuthError | null
  }> {
    try {
      if (credentials?.phone) {
        throw new AuthPluginNotEnabledError('signInWithOtp (phone)', 'phone-number')
      }
      if (!credentials?.email) {
        throw new AuthInvalidCredentialsError('An email is required to send a one-time password.')
      }
      const body = (await this._request('POST', '/email-otp/send-verification-otp', {
        email: credentials.email,
        type: 'sign-in',
      })) as Record<string, unknown> | null
      return { data: body ?? {}, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: null, error }
      }
      throw error
    }
  }

  /**
   * Verifies an email one-time password and signs the user in.
   *
   * Maps to `POST /auth/sign-in/email-otp` (`{ email, otp }`), which establishes the cookie
   * session; the JWT is then minted via `GET /auth/token`. SMS/phone OTP is not enabled.
   *
   * For a user with two-factor on the code is the first factor only, as a password is. A backend
   * that asks for the second step after it resolves the call with `session: null`,
   * `twoFactorRedirect: true` and the `twoFactorMethods` to finish with (never `'otp'`: the second
   * step must not come from the same mailbox), as {@link signInWithPassword} does; finish with
   * `twoFactor.verifyTotp` or `twoFactor.verifyBackupCode`. A backend that refuses it, and any
   * backend for a user whose only second factor is the emailed code, answers the error
   * `TWO_FACTOR_REQUIRES_PASSWORD` (403): they sign in with their password.
   */
  async verifyOtp(params: { email?: string; phone?: string; token: string }): Promise<{
    data: PasswordSignInData
    error: AuthError | null
  }> {
    try {
      if (params?.phone) {
        throw new AuthPluginNotEnabledError('verifyOtp (phone)', 'phone-number')
      }
      const { email, token } = params
      if (!email || !token) {
        throw new AuthInvalidCredentialsError(
          'An email and a one-time password are required to verify.'
        )
      }
      // Verifies the OTP and sets the session cookie, or the two-factor cookie, in one call.
      const { step, session } = await this._firstFactor(
        async (probe) =>
          (await this._request('POST', '/sign-in/email-otp', { email, otp: token }, undefined, probe)) as TwoFactorReply | null
      )
      if (step) return { data: step, error: null }
      if (!session) {
        throw new AuthSessionMissingError()
      }
      await this._notify('SIGNED_IN', session)
      return { data: { user: session.user, session }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { user: null, session: null }, error }
      }
      throw error
    }
  }

  /**
   * Sends a magic sign-in link to an email address.
   *
   * Maps to `POST /auth/sign-in/magic-link`; the server's `magicLink.sendMagicLink` hook delivers
   * a link that establishes the cookie session via `GET /auth/magic-link/verify` when followed.
   * A successful call means "link sent", not "signed in".
   */
  async signInWithMagicLink(params: { email: string; callbackURL?: string }): Promise<{
    data: Record<string, unknown> | null
    error: AuthError | null
  }> {
    try {
      if (!params?.email) {
        throw new AuthInvalidCredentialsError('An email is required to send a magic link.')
      }
      const callbackURL = this._redirectBackURL(params.callbackURL)
      const body = (await this._request('POST', '/sign-in/magic-link', {
        email: params.email,
        ...(callbackURL ? { callbackURL } : {}),
      })) as Record<string, unknown> | null
      return { data: body ?? {}, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: null, error }
      }
      throw error
    }
  }

  /**
   * What the sign-in redirect this page loaded from left the app to do, read without a request.
   * Today that is one case: an emailed (magic) link for a user with two-factor on comes back to its
   * callback with `?error=TWO_FACTOR_REQUIRED&two_factor_methods=...` instead of a session. In
   * cookie mode the result is the second step, as {@link signInWithPassword} reports it
   * (`twoFactorRedirect: true`, the `twoFactorMethods`); finish with a `twoFactor.verify*` call. In
   * token mode, or with no factor listed, it is an `error` (`code: 'TWO_FACTOR_REQUIRED'`, 403) that
   * says to sign in another way: in token mode the password or an emailed code, whose second step
   * the client can finish. Any other page gets `{ data: null, error: null }`, and so does this
   * page once a client on it signs in to this backend. The markers leave the address bar when the
   * first client on the page is created. Each client reads the landing when it is created, so every
   * client created on the address the page landed at reports it; one created after the page moved
   * on does not.
   *
   * @example
   * ```ts
   * const { data: step, error } = auth.getRedirectResult()
   * if (step?.twoFactorRedirect) showTwoStep(step.twoFactorMethods)
   * else if (error) showSignIn(error.message)
   * ```
   */
  getRedirectResult(): RedirectResult {
    const landing = this.landing
    if (!landing || landing.from !== pageLanding || landing.from.settled.has(this.url)) return NO_REDIRECT_RESULT
    return landing.result
  }

  /**
   * Whether this browser holds a session, read synchronously from local storage with no
   * request: for rendering a signed-in page before {@link getSession} settles, then letting
   * that read confirm it.
   *
   * - `true`: in token mode, the session store holds an unexpired session cookie. The session
   *   may still have been revoked or expired on the server, so the read may yet report signed out.
   * - `false`: in token mode, it holds none, so the read will report signed out.
   * - `null`: this client cannot tell. In cookie mode the session cookie is HTTP-only and
   *   unreadable here; a `amplifygen3_code` sign-in still being exchanged has not reached the store
   *   yet.
   *
   * It is a rendering hint, never an authorization decision: see {@link getSession}.
   *
   * @example
   * ```ts
   * const hint = auth.hasStoredSession()
   * if (hint === false) showSignIn()
   * else showApp() // and let getSession() correct it
   * ```
   */
  hasStoredSession(): boolean | null {
    if (!this.sessionJar || this.redirectExchange) return null
    return this.sessionJar.hasSession()
  }

  /**
   * Returns the current session, minting a fresh JWT when one is not already cached.
   *
   * The result is `{ data: { session }, error }`. `data` is never `null`: signed out is
   * `data.session === null`, and the user is `data.session.user`. This differs from the
   * upstream better-auth client, whose `getSession()` puts the user at `data.user` and returns
   * `data: null` when signed out -- a guard written for that shape (`if (!data?.user)`) treats
   * every user here as signed out.
   *
   * @example Guard a page
   * ```ts
   * const { data, error } = await client.getSession()
   * if (error) throw error
   * if (!data.session) return showSignIn()
   * render(data.session.user)
   * ```
   *
   * A cached JWT is served until it nears its expiry; only then is the cookie
   * session -- the authoritative credential -- re-read. That read asks
   * `GET /auth/get-session` first, which answers 200 with no user when signed out, and
   * exchanges a live session for a JWT at `GET /auth/token` only after that; so a
   * signed-out check is a plain `session: null` with no failed request. In token mode a jar
   * holding no session cookie answers `session: null` with no request at all. So this
   * does not by itself notice a session revoked elsewhere: it can keep returning the
   * cached JWT for the rest of that JWT's lifetime. The methods that invalidate the
   * session ({@link signOut}, {@link revokeSession}, {@link revokeSessions}) drop the
   * cache themselves to keep this truthful, and the composed client re-reads the session
   * when the backend refuses its JWT on a data request (`ReactiveAuth.sessionAfterRefusal`).
   * A re-read that finds no session where one was cached emits `SIGNED_OUT`.
   *
   * A read made while this client is signing in (a sign-up, a password, email-code, passkey
   * or two-factor sign-in, a `amplifygen3_code` exchange, or a refresh still in flight) waits for
   * that to finish, but never past {@link PENDING_SIGN_IN_WAIT_MS} after it started, and
   * returns its session. So a data
   * request issued right after `signUp` / `signIn` without awaiting it carries the new JWT
   * instead of going out as `anon`. With no sign-in in flight there is no wait. Concurrent
   * reads share one exchange.
   *
   * @remarks
   * The returned session and its JWT claims are CLIENT-CACHED and NOT verified here. Do NOT
   * base an authorization decision on them -- a tampered or stale local cache would fool it.
   * For authz, call {@link getUser}, which reads the server-authoritative
   * `GET /auth/get-session`. (The data plane still re-validates the JWT on every request, so
   * this only concerns trusting the claims in your own client code.)
   */
  async getSession(): Promise<{
    data: { session: Session | null }
    error: AuthError | null
  }> {
    const { data, error } = await this._getSessionForStore()
    return { data, error }
  }

  /**
   * {@link getSession}, plus `userFromServer`: whether this call read the session from the
   * cookie and its user is the server's record. When it is false (a reused JWT, or a read whose
   * `GET /auth/get-session` failed), a store showing the user re-reads it with {@link getUser}.
   *
   * @internal
   */
  async _getSessionForStore(): Promise<{
    data: { session: Session | null }
    error: AuthError | null
    userFromServer: boolean
  }> {
    try {
      // A sign-in started before this read (e.g. a sign-up not yet awaited) decides the session.
      await this._awaitPendingSignIns()
      if (this.currentSession && !this._isExpired(this.currentSession)) {
        return { data: { session: this.currentSession }, error: null, userFromServer: false }
      }

      const session = await this._sharedSessionRead()
      const userFromServer = session !== null && this.serverUserSessions.has(session)
      return { data: { session }, error: null, userFromServer }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { session: null }, error, userFromServer: false }
      }
      throw error
    }
  }

  /**
   * The session to send with after the backend refused `token`, a JWT this client handed out,
   * as a credential: the gateway's refusal, which comes before the request reaches the
   * database. The cached JWT can no longer be trusted, so the cookie session decides:
   *
   * - a live session: a fresh JWT is minted, cached and returned;
   * - no session: the cached one is dropped, `SIGNED_OUT` is emitted, and this returns `null`;
   * - a read that fails (a refused `apikey`, the auth server or its database unreachable): it
   *   rejects, and the cached session stays, so a signed-in user is never quietly dropped to
   *   `anon`.
   *
   * Refusals of one JWT share one read. A refusal of a JWT already replaced (by that read, or a
   * sign-in or sign-out) returns the current session without a request.
   *
   * @internal
   */
  async _sessionAfterRefusal(token: string): Promise<Session | null> {
    await this._awaitPendingSignIns()
    if (this.sessionRead || this.currentSession?.access_token === token) {
      return this._sharedSessionRead()
    }
    return this.currentSession
  }

  /**
   * The sign-in methods the backend serves, for a custom login screen: maps to
   * `GET /auth/methods`. Includes where passkey sign-in can work (`passkeyRelyingParty`).
   */
  async getMethods(): Promise<{ data: AuthMethods | null; error: AuthError | null }> {
    try {
      const body = (await this._request('GET', '/methods')) as AuthMethods | null
      return { data: body ?? null, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: null, error }
      }
      throw error
    }
  }

  /**
   * The cookie session's user, per `GET /auth/get-session` (200 with no user when signed out,
   * never a 401): `{ user }`, with `user` null when signed out, or `{ failure }` with the error
   * when the check failed, so the token exchange that follows still runs (see {@link _readSession}).
   *
   * A 401/403 is rethrown instead: since signed out is a 200, it means the request itself was
   * refused (a wrong or missing `apikey`), and the token exchange would map that same refusal
   * to a signed-out session with no error.
   */
  private async _serverSessionUser(): Promise<
    { user: NonNullable<GetSessionResponse['user']> | null } | { failure: unknown }
  > {
    try {
      const body = unwrap(
        (await this.betterAuth.getSession()) as BetterAuthResult<GetSessionResponse>
      )
      return { user: body?.user ?? null }
    } catch (e) {
      if (e instanceof AuthError && (e.status === 401 || e.status === 403)) {
        throw e
      }
      return { failure: e }
    }
  }

  /**
   * Returns the signed-in user.
   *
   * Reads `GET /auth/get-session`, which is server-authoritative, rather than
   * trusting the locally cached JWT claims.
   */
  async getUser(): Promise<{ data: { user: User | null }; error: AuthError | null }> {
    try {
      const body = unwrap(
        (await this.betterAuth.getSession()) as BetterAuthResult<GetSessionResponse>
      )
      const user = body?.user ? this._mapUser(body.user) : null
      return { data: { user }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { user: null }, error }
      }
      throw error
    }
  }

  /**
   * Exchanges the session cookie for a fresh JWT via `GET /auth/token`.
   *
   * This is the backend's analogue of a token refresh. It takes no refresh token because
   * BetterAuth issues none — authority comes from the cookie.
   */
  async refreshSession(): Promise<{
    data: { session: Session | null }
    error: AuthError | null
  }> {
    try {
      const session = await this._establish(async () => {
        const refreshed = await this._sessionFromCookie()
        if (refreshed) {
          await this._saveSession(refreshed)
        } else {
          await this._removeSession()
        }
        return refreshed
      })
      if (!session) {
        throw new AuthSessionMissingError()
      }
      await this._notify('TOKEN_REFRESHED', session)
      return { data: { session }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { session: null }, error }
      }
      throw error
    }
  }

  /**
   * Signs the user out.
   *
   * Maps to `POST /auth/sign-out`, which clears the server-side session and expires
   * the cookie. The locally cached session is dropped even if the request fails, so
   * a client that has lost connectivity does not keep presenting a stale session.
   */
  async signOut(): Promise<{ error: AuthError | null }> {
    let error: AuthError | null = null
    try {
      unwrap((await this.betterAuth.signOut()) as BetterAuthResult)
    } catch (e) {
      if (e instanceof AuthError) {
        error = e
      } else {
        throw e
      }
    }

    this.sessionJar?.clear()
    await this._removeSession()
    await this._notify('SIGNED_OUT', null)
    return { error }
  }

  /**
   * Subscribes to authentication state changes.
   *
   * Fires `INITIAL_SESSION` once on registration, then `SIGNED_IN`, `TOKEN_REFRESHED`,
   * `USER_UPDATED` and `SIGNED_OUT` as they occur ({@link AuthChangeEvent} says which call
   * fires which). `SIGNED_OUT` also fires when the client finds that a session it held has
   * ended elsewhere: a re-read of the cookie session (at the cached JWT's expiry, or after the
   * backend refused that JWT) finds none.
   *
   * `INITIAL_SESSION` carries the currently *cached* session, which is `null` until
   * something calls {@link getSession}. Subscribing performs no network I/O.
   */
  onAuthStateChange(
    callback: (event: AuthChangeEvent, session: Session | null) => void | Promise<void>
  ): { data: { subscription: Subscription } } {
    const id = `backend-auth-${this.listenerId++}`
    this.stateChangeListeners.set(id, callback)

    // Emit the initial state on a microtask so subscribers can finish registering
    // before the first callback lands. This deliberately reports only the *cached*
    // session and never issues a request: subscribing must not trigger network I/O,
    // which would fire on every client construction and outlive short-lived callers.
    // Call getSession() explicitly to mint a JWT.
    void Promise.resolve().then(async () => {
      try {
        await callback('INITIAL_SESSION', this.currentSession)
      } catch (e) {
        console.warn('@aws-amplifygen3/auth-js: onAuthStateChange listener threw', e)
      }
    })

    const subscription: Subscription = {
      id,
      callback,
      unsubscribe: () => {
        this.stateChangeListeners.delete(id)
      },
    }

    return { data: { subscription } }
  }

  /**
   * Fetches the auth server's JWKS (`GET /auth/jwks`).
   *
   * Exposed for callers that verify backend JWTs themselves. Note the gateway does
   * not verify user tokens locally — it delegates to the auth server — so this is
   * for consumer-side verification, not to mirror gateway behaviour.
   */
  async getJwks(): Promise<{ data: { keys: unknown[] } | null; error: AuthError | null }> {
    try {
      const body = unwrap(
        (await this.betterAuth.jwks()) as BetterAuthResult<{ keys?: unknown[] }>
      )
      return { data: { keys: body?.keys ?? [] }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: null, error }
      }
      throw error
    }
  }

  // ---------------------------------------------------------------------------
  // First-person account management
  //
  // Operations a signed-in user performs on their OWN account, over BetterAuth's
  // BASE endpoints — no plugin to enable, no email transport involved: change
  // password, update profile, and manage active sessions. Each needs the cookie
  // session and follows the same `{ data, error }` convention as the rest of this
  // client.
  //
  // Deliberately excluded because they are email-dependent and not wired end to
  // end on the backend today: password reset, email verification/resend, email change,
  // and account deletion. Those graduate here once the mail path is complete.
  // ---------------------------------------------------------------------------

  /**
   * Changes the signed-in user's password.
   *
   * Maps to `POST /auth/change-password`. The current password is required and a
   * wrong one comes back as an `error` (a 401), not a throw. Pass
   * `revokeOtherSessions: true` to sign every OTHER session out as part of the
   * change. On success the cookie session is re-exchanged for a fresh JWT and
   * `USER_UPDATED` is emitted.
   *
   * @param credentials.currentPassword The user's current password.
   * @param credentials.newPassword The replacement password. Length/strength
   * bounds are enforced server-side by the backend's auth settings (`backend.auth` in `amplify.jsonc`).
   * @param credentials.revokeOtherSessions When true, revoke all of the user's
   * other sessions as part of the change.
   */
  async changePassword(credentials: {
    currentPassword: string
    newPassword: string
    revokeOtherSessions?: boolean
  }): Promise<{ data: { user: User | null }; error: AuthError | null }> {
    try {
      const { currentPassword, newPassword } = credentials
      if (!currentPassword || !newPassword) {
        throw new AuthInvalidCredentialsError(
          'The current and new passwords are both required to change a password.'
        )
      }

      const body = (await this._request('POST', '/change-password', {
        currentPassword,
        newPassword,
        ...(credentials.revokeOtherSessions !== undefined && {
          revokeOtherSessions: credentials.revokeOtherSessions,
        }),
      })) as { user?: NonNullable<GetSessionResponse['user']> } | null

      // A password change rotates the session server-side, so re-mint the JWT
      // from the (still-valid) cookie and refresh the cached session.
      const session = await this._establish(() => this._remint())
      if (session) {
        await this._notify('USER_UPDATED', session)
      }

      const user = body?.user ? this._mapUser(body.user) : (session?.user ?? null)
      return { data: { user }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { user: null }, error }
      }
      throw error
    }
  }

  /**
   * Updates the signed-in user's profile.
   *
   * Maps to `POST /auth/update-user`, which accepts profile fields (`name`,
   * `image`). It does **not** change the email or password: use
   * {@link changePassword} for the password, and note that changing an email is a
   * separate, email-verification-gated flow the backend does not wire today.
   *
   * The update endpoint returns only a success flag, so the fresh user is read
   * back from `GET /auth/get-session`. Emits `USER_UPDATED`.
   *
   * @param attributes.name New display name.
   * @param attributes.image New avatar image URL.
   */
  async updateUser(attributes: {
    name?: string
    image?: string
  }): Promise<{ data: { user: User | null }; error: AuthError | null }> {
    try {
      await this._request('POST', '/update-user', { ...attributes })

      // update-user returns `{ status: true }`, not the user, so read the
      // authoritative record back from the server.
      const body = unwrap(
        (await this.betterAuth.getSession()) as BetterAuthResult<GetSessionResponse>
      )
      const user = body?.user ? this._mapUser(body.user) : null

      // Reflect a changed claim (e.g. name) in the cached session, if signed in.
      // Notify only when a session exists — `USER_UPDATED` must carry a non-null
      // session (only `SIGNED_OUT` intentionally carries null), matching signIn/
      // signUp/changePassword.
      const session = await this._establish(() => this._remint())
      if (session) {
        await this._notify('USER_UPDATED', session)
      }

      return { data: { user }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { user: null }, error }
      }
      throw error
    }
  }

  /**
   * Lists the signed-in user's active sessions.
   *
   * Maps to `GET /auth/list-sessions`. Useful for a "where you're signed in" view;
   * pair with {@link revokeSession} to sign a specific one out.
   */
  async listSessions(): Promise<{ data: { sessions: UserSession[] }; error: AuthError | null }> {
    try {
      const body = (await this._request('GET', '/list-sessions')) as UserSession[] | null
      return { data: { sessions: Array.isArray(body) ? body : [] }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { sessions: [] }, error }
      }
      throw error
    }
  }

  /**
   * Revokes one of the user's sessions by its token.
   *
   * Maps to `POST /auth/revoke-session`. The `token` comes from
   * {@link listSessions} (each session's `token`). Revoking the current session's
   * token signs this client out server-side, so the locally cached JWT is re-derived
   * from the cookie straight away: if the cookie session is gone, the local session
   * is cleared and `SIGNED_OUT` is emitted, mirroring {@link revokeSessions}.
   *
   * @param params.token The session token to revoke.
   */
  async revokeSession(params: {
    token: string
  }): Promise<{ data: { success: boolean }; error: AuthError | null }> {
    try {
      if (!params?.token) {
        throw new AuthInvalidCredentialsError('A session token is required to revoke a session.')
      }
      await this._request('POST', '/revoke-session', { token: params.token })
      await this._resyncAfterRevoke()
      return { data: { success: true }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { success: false }, error }
      }
      throw error
    }
  }

  /**
   * Revokes every OTHER session, keeping the current one.
   *
   * Maps to `POST /auth/revoke-other-sessions` — the "sign out everywhere else"
   * action. The current session is unaffected.
   */
  async revokeOtherSessions(): Promise<{ data: { success: boolean }; error: AuthError | null }> {
    try {
      await this._request('POST', '/revoke-other-sessions', {})
      return { data: { success: true }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { success: false }, error }
      }
      throw error
    }
  }

  /**
   * Revokes ALL of the user's sessions, including the current one.
   *
   * Maps to `POST /auth/revoke-sessions` — "sign out everywhere". Because this
   * invalidates the current cookie session too, the local session is cleared and
   * `SIGNED_OUT` is emitted, mirroring {@link signOut}.
   */
  async revokeSessions(): Promise<{ data: { success: boolean }; error: AuthError | null }> {
    let error: AuthError | null = null
    try {
      await this._request('POST', '/revoke-sessions', {})
    } catch (e) {
      if (e instanceof AuthError) {
        error = e
      } else {
        throw e
      }
    }

    // Clear the local session regardless of the request outcome, exactly as
    // signOut does: on success the current session was revoked server-side, and
    // on failure the session may already be gone, so a client that lost
    // connectivity must not keep presenting it.
    await this._removeSession()
    await this._notify('SIGNED_OUT', null)
    return { data: { success: error === null }, error }
  }

  // `service_role` is never reachable from here. It is a server-only capability:
  // a server SigV4-signs as a principal with `amplifygen3:Connect` in the backend's
  // account, via `createServerAdmin` in `@aws-amplifygen3/auth-js/server`. Keeping the
  // service_role path off this client-reachable class keeps it out of a browser
  // bundle.

  // ---------------------------------------------------------------------------
  // Unavailable sign-in surfaces (OAuth / ID-token / SSO / anonymous)
  //
  // The sign-in methods immediately below mirror supabase-js method names and have
  // a direct BetterAuth analogue, but the analogue's plugin is not available to a
  // browser client on the backend today. Each is declared so the
  // shape of the eventual API is fixed and discoverable, and each throws
  // AuthPluginNotEnabledError naming the plugin an operator would enable.
  // (The email flows further down ARE served when the email bridge is configured;
  // the two-factor (served) / passkey / identities / admin groups carry their own status in their
  // own doc-comments.)
  //
  // They are deliberately NOT omitted. A caller migrating from supabase-js who
  // calls `backend.auth.signInWithOAuth(...)` gets a precise, actionable error
  // instead of `undefined is not a function`, and `grep AuthPluginNotEnabledError`
  // enumerates the whole gap in one shot.
  //
  // TODO(auth-js): implement each of these when the corresponding BetterAuth
  // plugin is enabled server-side. The signatures here are intentionally minimal —
  // settle them against the plugin's real request/response shapes at that point
  // rather than treating these as frozen contracts.
  // ---------------------------------------------------------------------------

  /**
   * Sign in with a third-party OAuth/OIDC provider (authorization-code redirect).
   *
   * Maps to BetterAuth's core social sign-in: `POST /auth/sign-in/social` with the provider
   * id. BetterAuth's `generic-oauth` plugin registers each custom OIDC provider as a
   * first-class social provider (as of BetterAuth 1.7.7 it has no plugin-specific endpoints;
   * the old `/sign-in/oauth2` route was removed), so a Cognito/Okta/etc. provider is invoked
   * the same way a built-in google/github one is. This does NOT establish a session — it
   * returns the provider's authorization `url`, which the caller redirects the browser to. The
   * auth server owns the callback (`/auth/callback/:providerId`): it exchanges the code, sets
   * the `__Host-amplifygen3.session_token` cookie, and redirects to `callbackURL`. On return the app mints
   * the JWT via {@link getSession} (`GET /auth/token`). Served when the backend configures the
   * provider (a built-in `socialProviders` entry or a `plugins.genericOAuth` provider);
   * otherwise the error comes back in `error`, not a throw.
   *
   * Shape mirrors supabase-js `signInWithOAuth` (`{ data: { provider, url }, error }`).
   */
  async signInWithOAuth(credentials: { provider: string; callbackURL?: string }): Promise<{
    data: { provider: string; url: string | null }
    error: AuthError | null
  }> {
    const provider = credentials?.provider
    try {
      if (!provider) {
        throw new AuthInvalidCredentialsError('A provider is required to sign in with OAuth.')
      }
      // In token mode the backend parks the provider's callback for this client to resume with
      // its jar, which holds the flow's state cookie (see _startOAuth).
      const callbackURL = this._redirectBackURL(credentials.callbackURL)
      const body = (await this._startOAuth('/sign-in/social', 'sign-in', {
        provider,
        ...(callbackURL ? { callbackURL } : {}),
      })) as { url?: string; redirect?: boolean } | null
      return { data: { provider, url: body?.url ?? null }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { provider: provider ?? '', url: null }, error }
      }
      throw error
    }
  }

  /**
   * Redeem a `amplifygen3_code` for a session, in token mode. The client does this itself when a page
   * loads with `?amplifygen3_code=` (the redirect back from an OAuth, magic-link or email-verification
   * flow it started), so an app rarely calls it. An OAuth code needs the verifier this browser
   * kept when the flow started; an email-link code does not. Maps to
   * `POST /auth/token-mode/exchange`; the session arrives in `X-AmplifyGen3-Set-Session`, never in the
   * body.
   *
   * In cookie mode there is no code to exchange (the backend sets its cookie on the redirect
   * itself), so this returns a `token_mode_required` error.
   */
  async exchangeCodeForSession(authCode: string): Promise<{
    data: { session: Session | null }
    error: AuthError | null
  }> {
    return this._exchangeCode(authCode)
  }

  /**
   * {@link exchangeCodeForSession}'s body. `cached` is called once the exchange's session is
   * cached (or the exchange failed), before any listener is notified.
   */
  private async _exchangeCode(
    authCode: string,
    cached?: () => void
  ): Promise<{ data: { session: Session | null }; error: AuthError | null }> {
    if (!this.sessionJar) {
      return {
        data: { session: null },
        error: new AuthError('exchangeCodeForSession needs authMode "token"', 400, 'token_mode_required'),
      }
    }
    try {
      // Each attempt spends the verifier (the backend burns the code either way); the next flow
      // starts a new one.
      const verifier = this.pkceStore.getItem(this._pkceKey())
      this.pkceStore.removeItem(this._pkceKey())
      let session: Session | null
      try {
        session = await this._establish(async () => {
          await this._request('POST', '/token-mode/exchange', {
            code: authCode,
            ...(verifier ? { verifier } : {}),
          })
          await this._removeSession()
          const exchanged = await this._readSession()
          if (exchanged) await this._saveSession(exchanged)
          return exchanged
        })
      } finally {
        cached?.()
      }
      if (session) {
        await this._notify('SIGNED_IN', session)
      }
      return { data: { session }, error: null }
    } catch (error) {
      if (error instanceof AuthError) return { data: { session: null }, error }
      throw error
    }
  }

  /**
   * Sign in with an OIDC ID token obtained out of band.
   *
   * BetterAuth analogue: `generic-oauth`'s ID-token sign-in.
   *
   * @throws {AuthPluginNotEnabledError} always, on this backend.
   */
  async signInWithIdToken(_credentials: { provider: string; token: string }): Promise<never> {
    throw new AuthPluginNotEnabledError('signInWithIdToken', 'generic-oauth')
  }

  /**
   * Begin a SAML/OIDC single-sign-on flow.
   *
   * BetterAuth analogue: the `@better-auth/sso` package — not part of core
   * better-auth, so enabling it means adding a dependency to the auth
   * server as well as configuring it.
   *
   * @throws {AuthPluginNotEnabledError} always, on this backend.
   */
  async signInWithSSO(_params: { domain?: string; providerId?: string }): Promise<never> {
    throw new AuthPluginNotEnabledError('signInWithSSO', 'sso')
  }

  /**
   * Sign in anonymously.
   *
   * BetterAuth has an `anonymous` plugin, but note the backend already has a *different*
   * anonymous concept that needs no auth call at all: a request carrying no token
   * is treated as the `anon` role by the gateway (Aurora and Local engines only).
   * For read-only public access, send no credential rather than reaching for this.
   *
   * @throws {AuthPluginNotEnabledError} always, on this backend.
   */
  async signInAnonymously(): Promise<never> {
    throw new AuthPluginNotEnabledError('signInAnonymously', 'anonymous')
  }

  // ---------------------------------------------------------------------------
  // Email flows — served (require the server's email bridge to be configured)
  // ---------------------------------------------------------------------------

  /**
   * Sends a password-reset email.
   *
   * Maps to `POST /auth/request-password-reset`. The server's
   * `emailAndPassword.sendResetPassword` hook delivers a link carrying a one-time
   * token; complete the reset with {@link resetPassword}. Resolves without error
   * even for an unknown address — the server does not disclose account existence.
   *
   * @param email The address to send the reset link to.
   * @param options.redirectTo Where the emailed link should point. Must be a
   * trusted origin (the server validates it against `trustedOrigins`); BetterAuth
   * appends the reset `token` as a query parameter.
   *
   * On `createClient(...).auth` (`AuthClientApi`) this is
   * `requestPasswordReset({ email, redirectTo })` — one object argument.
   */
  async resetPasswordForEmail(
    email: string,
    options?: { redirectTo?: string }
  ): Promise<{ data: Record<string, unknown> | null; error: AuthError | null }> {
    try {
      if (!email) {
        throw new AuthInvalidCredentialsError('An email is required to request a password reset.')
      }
      const body = (await this._request('POST', '/request-password-reset', {
        email,
        ...(options?.redirectTo ? { redirectTo: options.redirectTo } : {}),
      })) as Record<string, unknown> | null
      return { data: body ?? {}, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: null, error }
      }
      throw error
    }
  }

  /**
   * Completes a password reset using the token from the reset email.
   *
   * Maps to `POST /auth/reset-password`. The token is the one BetterAuth appended
   * to the link built by {@link resetPasswordForEmail}; on success the password is
   * replaced and existing sessions are revoked server-side.
   *
   * @param params.token The one-time reset token from the emailed link.
   * @param params.newPassword The replacement password. Length bounds are enforced
   * server-side by the backend's auth settings (`backend.auth` in `amplify.jsonc`).
   */
  async resetPassword(params: { token: string; newPassword: string }): Promise<{
    data: Record<string, unknown> | null
    error: AuthError | null
  }> {
    try {
      const { token, newPassword } = params
      if (!token || !newPassword) {
        throw new AuthInvalidCredentialsError(
          'A reset token and a new password are required to reset a password.'
        )
      }
      const body = (await this._request('POST', '/reset-password', {
        token,
        newPassword,
      })) as Record<string, unknown> | null
      return { data: body ?? {}, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: null, error }
      }
      throw error
    }
  }

  /**
   * Resends the email-verification message for an address.
   *
   * Maps to `POST /auth/send-verification-email`. The server's
   * `emailVerification.sendVerificationEmail` hook delivers the link. By default
   * no verification email is sent on sign-up; one is sent when the backend's auth config
   * sets `requireEmailVerification` or `sendOnSignUp`. Use this to send the link
   * on demand, or to resend it to a user who did not receive or acted too late on
   * the original.
   *
   * @param email The address to (re)send the verification link to.
   * @param options.callbackURL Where the emailed link should redirect after the
   * server verifies the token. Must be a trusted origin.
   *
   * On `createClient(...).auth` (`AuthClientApi`) the same name takes one object:
   * `resendVerificationEmail({ email, callbackURL })`.
   */
  async resendVerificationEmail(
    email: string,
    options?: { callbackURL?: string }
  ): Promise<{ data: Record<string, unknown> | null; error: AuthError | null }> {
    try {
      if (!email) {
        throw new AuthInvalidCredentialsError('An email is required to resend verification.')
      }
      const callbackURL = this._redirectBackURL(options?.callbackURL)
      const body = (await this._request('POST', '/send-verification-email', {
        email,
        ...(callbackURL ? { callbackURL } : {}),
      })) as Record<string, unknown> | null
      return { data: body ?? {}, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: null, error }
      }
      throw error
    }
  }

  /**
   * Requests a change to the signed-in user's email address.
   *
   * Maps to `POST /auth/change-email`. The server's `user.changeEmail` hook sends a
   * confirmation to the current address; the email is only updated after that link
   * is followed, so a successful call here means "confirmation sent", not "email
   * changed".
   *
   * @param params.newEmail The address to change to.
   * @param params.callbackURL Where the confirmation link should redirect after the
   * server applies the change. Must be a trusted origin.
   */
  async changeEmail(params: { newEmail: string; callbackURL?: string }): Promise<{
    data: Record<string, unknown> | null
    error: AuthError | null
  }> {
    try {
      const { newEmail } = params
      if (!newEmail) {
        throw new AuthInvalidCredentialsError('A new email is required to change the email address.')
      }
      const body = (await this._request('POST', '/change-email', {
        newEmail,
        ...(params.callbackURL ? { callbackURL: params.callbackURL } : {}),
      })) as Record<string, unknown> | null
      return { data: body ?? {}, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: null, error }
      }
      throw error
    }
  }

  /**
   * Two-factor authentication (BetterAuth `two-factor` plugin: TOTP, an emailed
   * one-time code, and encrypted backup codes).
   *
   * BetterAuth-native: there is no factor id, challenge id, or
   * assurance-level (AAL) model. `enable` returns the provisioning URI and backup
   * codes; the user then proves possession with `verifyTotp` before the factor
   * arms (`skipVerificationOnEnable: false` server-side). `verifyTotp` and
   * `verifyBackupCode` also complete a 2FA-gated sign-in, so on success the cookie
   * session is re-exchanged for a fresh JWT and `SIGNED_IN` is emitted.
   *
   * Served only when the backend's auth settings (`backend.auth` in `amplify.jsonc`) enable `plugins.twoFactor`;
   * otherwise a call comes back as an `error` (the route is unregistered), not a
   * throw. TOTP needs no email/SMS transport, so it works on any backend that
   * turns the plugin on. The emailed-code factor (`sendOtp`/`verifyOtp`) also needs
   * `plugins.twoFactor.otp` and email delivery; for a signed-in user, the first
   * verified code arms two-factor with no authenticator app.
   */
  readonly twoFactor: TwoFactorApi = {
    enable: async ({ password, issuer }) => {
      try {
        if (!password) {
          throw new AuthInvalidCredentialsError(
            'A password is required to enable two-factor authentication.'
          )
        }
        const body = (await this._request('POST', '/two-factor/enable', {
          password,
          ...(issuer ? { issuer } : {}),
        })) as { totpURI?: string; backupCodes?: string[] } | null
        return {
          data: { totpURI: body?.totpURI ?? '', backupCodes: body?.backupCodes ?? [] },
          error: null,
        }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    disable: async ({ password }) => {
      try {
        if (!password) {
          throw new AuthInvalidCredentialsError(
            'A password is required to disable two-factor authentication.'
          )
        }
        await this._request('POST', '/two-factor/disable', { password })
        return { data: { status: true }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    getTotpUri: async ({ password }) => {
      try {
        if (!password) {
          throw new AuthInvalidCredentialsError('A password is required to read the TOTP URI.')
        }
        const body = (await this._request('POST', '/two-factor/get-totp-uri', { password })) as {
          totpURI?: string
        } | null
        return { data: { totpURI: body?.totpURI ?? '' }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    verifyTotp: ({ code, trustDevice }) =>
      this._verifyTwoFactor('/two-factor/verify-totp', { code, trustDevice }),
    generateBackupCodes: async ({ password }) => {
      try {
        if (!password) {
          throw new AuthInvalidCredentialsError('A password is required to generate backup codes.')
        }
        const body = (await this._request('POST', '/two-factor/generate-backup-codes', {
          password,
        })) as { backupCodes?: string[] } | null
        return { data: { backupCodes: body?.backupCodes ?? [] }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    sendOtp: async (params) => {
      try {
        const body = (await this._request(
          'POST',
          '/two-factor/send-otp',
          params?.trustDevice !== undefined ? { trustDevice: params.trustDevice } : {}
        )) as { status?: boolean } | null
        return { data: { status: body?.status ?? true }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    verifyOtp: ({ code, trustDevice }) =>
      this._verifyTwoFactor('/two-factor/verify-otp', { code, trustDevice }),
    verifyBackupCode: ({ code, trustDevice, disableSession }) =>
      this._verifyTwoFactor('/two-factor/verify-backup-code', { code, trustDevice, disableSession }),
  }

  /**
   * Passkey / WebAuthn (BetterAuth `@better-auth/passkey` plugin — passwordless,
   * **not** the Supabase `mfa.webauthn` second factor).
   *
   * The one-shot `register`/`signIn` helpers run the browser ceremony
   * (`@simplewebauthn/browser`'s `startRegistration`/`startAuthentication`, which
   * wrap `navigator.credentials.create`/`.get`) between the two server calls. The
   * `start*`/`verify*` pairs are the same flow split in two for callers that drive
   * `navigator.credentials.*` themselves. `signIn` / `verifyAuthentication`
   * complete a sign-in, so on success the cookie session is re-exchanged for a
   * fresh JWT and `SIGNED_IN` is emitted — exactly as {@link signInWithPassword}
   * and the two-factor verify path do.
   *
   * Served only when the backend's auth settings (`backend.auth` in `amplify.jsonc`) enable `plugins.passkey`;
   * otherwise a call comes back as an `error` (the route is unregistered), not a
   * throw. A cancelled or failed browser ceremony (`WebAuthnError`) is likewise
   * mapped to an `error`, keeping the `{ data, error }` contract.
   */
  readonly passkey: PasskeyApi = {
    register: async (options) => {
      const started = await this.passkey.startRegistration(options)
      if (started.error || !started.data) {
        return { data: null, error: started.error }
      }
      try {
        const credential = await browserStartRegistration({ optionsJSON: started.data })
        return await this.passkey.verifyRegistration(credential, { name: options?.name })
      } catch (error) {
        const authError = this._toPasskeyAuthError(error)
        if (authError) {
          return { data: null, error: authError }
        }
        throw error
      }
    },
    startRegistration: async (options) => {
      try {
        const query = new URLSearchParams()
        if (options?.authenticatorAttachment) {
          query.set('authenticatorAttachment', options.authenticatorAttachment)
        }
        if (options?.name) {
          query.set('name', options.name)
        }
        const qs = query.toString()
        const body = (await this._request(
          'GET',
          `/passkey/generate-register-options${qs ? `?${qs}` : ''}`
        )) as PublicKeyCredentialCreationOptionsJSON | null
        return { data: body ?? null, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    verifyRegistration: async (credential, options) => {
      try {
        const body = (await this._request('POST', '/passkey/verify-registration', {
          response: credential,
          ...(options?.name ? { name: options.name } : {}),
        })) as Passkey | null
        return { data: body ?? null, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    signIn: async (options) => {
      const started = await this.passkey.startAuthentication()
      if (started.error || !started.data) {
        return { data: { session: null }, error: started.error }
      }
      try {
        const credential = await browserStartAuthentication({
          optionsJSON: started.data,
          ...(options?.autoFill !== undefined ? { useBrowserAutofill: options.autoFill } : {}),
        })
        return await this.passkey.verifyAuthentication(credential)
      } catch (error) {
        const authError = this._toPasskeyAuthError(error)
        if (authError) {
          return { data: { session: null }, error: authError }
        }
        throw error
      }
    },
    startAuthentication: async () => {
      try {
        // The options set the challenge cookie that verify-authentication reads.
        const probe = setSessionProbe()
        const body = (await this._request(
          'GET',
          '/passkey/generate-authenticate-options',
          undefined,
          undefined,
          probe
        )) as PublicKeyCredentialRequestOptionsJSON | null
        this._requireTokenModeSession(probe, 'step')
        return { data: body ?? null, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    verifyAuthentication: async (credential) => {
      try {
        const session = await this._establish(async () => {
          await this._request('POST', '/passkey/verify-authentication', { response: credential })
          return this._remint()
        })
        if (session) {
          await this._notify('SIGNED_IN', session)
        }
        return { data: { session }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { session: null }, error }
        }
        throw error
      }
    },
    list: async () => {
      try {
        const body = (await this._request('GET', '/passkey/list-user-passkeys')) as Passkey[] | null
        return { data: { passkeys: Array.isArray(body) ? body : [] }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { passkeys: [] }, error }
        }
        throw error
      }
    },
    delete: async (id) => {
      try {
        if (!id) {
          throw new AuthInvalidCredentialsError('A passkey id is required to delete a passkey.')
        }
        const body = (await this._request('POST', '/passkey/delete-passkey', { id })) as {
          status?: boolean
        } | null
        return { data: { status: body?.status ?? true }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
    update: async (id, name) => {
      try {
        if (!id) {
          throw new AuthInvalidCredentialsError('A passkey id is required to rename a passkey.')
        }
        if (!name?.trim()) {
          throw new AuthInvalidCredentialsError('A non-empty name is required to rename a passkey.')
        }
        const body = (await this._request('POST', '/passkey/update-passkey', {
          id,
          name: name.trim(),
        })) as {
          passkey?: Passkey
        } | null
        return { data: body?.passkey ?? null, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: null, error }
        }
        throw error
      }
    },
  }

  /**
   * A signed-in user's linked provider accounts.
   *
   * `list` and `unlink` are BetterAuth BASE account endpoints (not gated on any
   * plugin) — they work with just a session. `link` is the OAuth-redirect half
   * (BetterAuth's core `POST /auth/link-social`): it returns an authorization `url` the
   * browser follows, and is served when the backend configures the provider (a built-in
   * `socialProviders` entry or a `plugins.genericOAuth` provider, which registers as a
   * first-class social provider); otherwise its error comes back in `error`, not a throw.
   *
   * For a password-only user, `list` returns the single `credential` account;
   * `unlink` refuses to remove a user's only account (last-account protection),
   * so it is meaningful once a second provider has been linked.
   */
  readonly identities = {
    /**
     * Lists the user's linked accounts. Maps to `GET /auth/list-accounts`. On the page a token-mode
     * link returned to, it first waits for that link's resume, so the new account is listed.
     */
    list: async (): Promise<{ data: { accounts: UserAccount[] }; error: AuthError | null }> => {
      try {
        await this._afterRedirectExchange()
        const body = (await this._request('GET', '/list-accounts')) as UserAccount[] | null
        return { data: { accounts: Array.isArray(body) ? body : [] }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { accounts: [] }, error }
        }
        throw error
      }
    },
    /**
     * Link another provider to the signed-in user (authorization-code redirect).
     *
     * Maps to BetterAuth's core `POST /auth/link-social` with the provider id. Like
     * {@link signInWithOAuth} it does NOT complete inline — it returns the provider's
     * authorization `url` for the browser to follow; the auth server's callback finishes the
     * link. Served when the backend configures the provider (a built-in `socialProviders` entry
     * or a `plugins.genericOAuth` provider); otherwise the error comes back in `error`, not a throw.
     */
    link: async (params: {
      provider: string
      callbackURL?: string
    }): Promise<{ data: { url: string | null }; error: AuthError | null }> => {
      try {
        if (!params?.provider) {
          throw new AuthInvalidCredentialsError('A provider is required to link an account.')
        }
        // In token mode the backend parks the provider's callback for this client to resume with
        // its jar, so a link finishes only in the browser that started it (see _startOAuth).
        await this._afterRedirectExchange()
        const callbackURL = this._redirectBackURL(params.callbackURL)
        const body = (await this._startOAuth('/link-social', 'link', {
          provider: params.provider,
          ...(callbackURL ? { callbackURL } : {}),
        })) as { url?: string; redirect?: boolean } | null
        return { data: { url: body?.url ?? null }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { url: null }, error }
        }
        throw error
      }
    },
    /**
     * Unlinks a linked account. `accountId` is the account's record `id` from
     * {@link identities}.`list` (the auth server matches its own account id, not the
     * provider's `accountId` field).
     * Maps to `POST /auth/unlink-account`. The server refuses to unlink a user's
     * only account, which comes back as an `error`, not a throw.
     */
    unlink: async (params: {
      accountId: string
    }): Promise<{ data: { success: boolean }; error: AuthError | null }> => {
      try {
        if (!params?.accountId) {
          throw new AuthInvalidCredentialsError('An accountId is required to unlink an account.')
        }
        await this._afterRedirectExchange()
        await this._request('POST', '/unlink-account', { accountId: params.accountId })
        return { data: { success: true }, error: null }
      } catch (error) {
        if (error instanceof AuthError) {
          return { data: { success: false }, error }
        }
        throw error
      }
    },
  }

  /**
   * Administrative user management.
   *
   * BetterAuth analogue: the `admin` plugin (`createUser`, `listUsers`,
   * `removeUser`, …). The backend **does** serve admin user CRUD, but it is a
   * **server-only** capability authorized as `service_role` (which bypasses RLS) by
   * a SigV4-signed request, so it lives behind the `/server` entrypoint as
   * `createServerAdmin` in `@aws-amplifygen3/auth-js/server` — never on this
   * client-reachable class. These members therefore stay throwing stubs: an admin
   * operation must go through `/server`, not a browser client.
   *
   * Every member throws {@link AuthPluginNotEnabledError} on this client.
   */
  readonly admin = {
    createUser: async (_attributes?: unknown): Promise<never> => {
      throw new AuthPluginNotEnabledError('admin.createUser', 'admin')
    },
    listUsers: async (_params?: unknown): Promise<never> => {
      throw new AuthPluginNotEnabledError('admin.listUsers', 'admin')
    },
    getUserById: async (_id?: string): Promise<never> => {
      throw new AuthPluginNotEnabledError('admin.getUserById', 'admin')
    },
    updateUserById: async (_id?: string, _attributes?: unknown): Promise<never> => {
      throw new AuthPluginNotEnabledError('admin.updateUserById', 'admin')
    },
    deleteUser: async (_id?: string): Promise<never> => {
      throw new AuthPluginNotEnabledError('admin.deleteUser', 'admin')
    },
    inviteUserByEmail: async (_email?: string): Promise<never> => {
      throw new AuthPluginNotEnabledError('admin.inviteUserByEmail', 'admin')
    },
    generateLink: async (_params?: unknown): Promise<never> => {
      throw new AuthPluginNotEnabledError('admin.generateLink', 'admin')
    },
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Shared body for the two-factor verification endpoints (`verify-totp`,
   * `verify-backup-code`). Each completes a 2FA-gated sign-in, so on success the
   * cookie session is re-exchanged for a fresh JWT and `SIGNED_IN` is emitted —
   * exactly as {@link signInWithPassword} does after the password step.
   */
  private async _verifyTwoFactor(
    path: string,
    params: { code: string; trustDevice?: boolean; disableSession?: boolean }
  ): Promise<{ data: { session: Session | null }; error: AuthError | null }> {
    try {
      if (!params.code) {
        throw new AuthInvalidCredentialsError(
          'A verification code is required to verify two-factor authentication.'
        )
      }
      const session = await this._establish(async () => {
        await this._request('POST', path, {
          code: params.code,
          ...(params.trustDevice !== undefined && { trustDevice: params.trustDevice }),
          ...(params.disableSession !== undefined && { disableSession: params.disableSession }),
        })
        return this._remint()
      })
      if (session) {
        await this._notify('SIGNED_IN', session)
      }
      return { data: { session }, error: null }
    } catch (error) {
      if (error instanceof AuthError) {
        return { data: { session: null }, error }
      }
      throw error
    }
  }

  /**
   * Maps an error thrown mid-passkey-ceremony to an `AuthError` for the
   * `{ data, error }` contract, or returns `null` to signal "rethrow".
   *
   * An `AuthError` (a non-2xx from the server) passes through. A `WebAuthnError`
   * from `@simplewebauthn/browser` — the user cancelling the prompt, an aborted
   * ceremony, an authenticator already registered — is a client-side outcome, not
   * a fault, so it becomes a `400` `AuthError` carrying the WebAuthn code. Any
   * other throw (a programming error) is rethrown.
   */
  private _toPasskeyAuthError(error: unknown): AuthError | null {
    if (error instanceof AuthError) {
      return error
    }
    if (error instanceof WebAuthnError) {
      return new AuthError(error.message, 400, error.code)
    }
    return null
  }

  /**
   * Waits for the page's redirect exchange (a `?amplifygen3_code=` or `?amplifygen3_resume=` started
   * at construction), so a read on the page a redirect returned to sees what that redirect did: a
   * token-mode link is attached only when its resume runs.
   */
  private async _afterRedirectExchange(): Promise<void> {
    if (this.redirectExchange) await this.redirectExchange
  }

  /**
   * Mints a JWT from the cookie session and assembles a `Session`.
   *
   * Returns `null` when there is no valid cookie session, which is the normal
   * signed-out case rather than an error. In token mode it first waits for a `?amplifygen3_code=`
   * exchange started at construction, so a page loaded by a sign-in redirect reads the session
   * that redirect brought.
   */
  private async _sessionFromCookie(): Promise<Session | null> {
    await this._afterRedirectExchange()
    // In token mode the jar is the only credential a request carries (`credentials: 'omit'`), so
    // an empty jar is signed out without asking: a page load needs no round trip to show sign-in.
    if (this.sessionJar && !this.sessionJar.hasSession()) return null
    return this._readSession()
  }

  /**
   * The cookie session as a Session: every path that establishes or reads one (sign-in, sign-up,
   * a 2FA verify, a passkey sign-in, getSession, refresh) comes through here.
   *
   * It asks `GET /auth/get-session` first. Signed out, that answers 200 with no user, so this
   * returns null without the `/auth/token` exchange (which would 401). Signed in, the session's
   * user is that server record (name, image, emailVerified, twoFactorEnabled), where the JWT
   * claims carry only id, email and name. If the check itself fails, the exchange still runs and
   * the user falls back to the claims; a refused check (401/403) is thrown instead (see
   * {@link _serverSessionUser}).
   *
   * Signed out needs an answer: the check's 200 with no user, or a refused exchange after a
   * check that answered. After a failed check, a refused exchange throws the check's failure.
   * One outage fails both: with the auth database down, get-session errors while the exchange's
   * own session lookup reads the error as no session and answers 401, which is no sign-out.
   */
  private async _readSession(): Promise<Session | null> {
    const check = await this._serverSessionUser()
    if ('user' in check && check.user === null) {
      return null
    }
    let token: string
    try {
      // `token()` is the path proxy reaching `GET /auth/token`: the jwt plugin
      // registers no client action for it, and none is needed.
      const body = unwrap((await this.betterAuth.token()) as BetterAuthResult<TokenResponse>)
      if (!body?.token) {
        return null
      }
      token = body.token
    } catch (e) {
      // 401/403 from /auth/token means "no usable cookie session", not a fault, once the check
      // has answered.
      if (e instanceof AuthError && (e.status === 401 || e.status === 403)) {
        if ('failure' in check) throw check.failure
        return null
      }
      throw e
    }

    const claims = this._claims(token)
    const expiresAt = typeof claims?.exp === 'number' ? claims.exp : undefined

    const session: Session = {
      access_token: token,
      // The backend issues no refresh token. The field is retained because the public
      // Session type declares it; it is always empty and must not be treated as a
      // credential.
      refresh_token: '',
      expires_at: expiresAt,
      expires_in: expiresAt ? Math.max(0, expiresAt - Math.floor(Date.now() / 1000)) : 0,
      token_type: 'bearer',
      user:
        'user' in check && check.user
          ? this._mapUser(check.user)
          : this._userFromClaims(claims, token),
    }
    if ('user' in check && check.user) this.serverUserSessions.add(session)
    return session
  }

  /**
   * Runs a first-factor sign-in call (`send`, handed the probe for its response) and returns the
   * second step it stopped at (BetterAuth's two-factor challenge) or the session it established.
   * In token mode the response must carry the cookies the next call reads: the challenge cookie
   * for a step, the session for a sign-in.
   */
  private _firstFactor(
    send: (probe: SetSessionProbe) => Promise<TwoFactorReply | null>
  ): Promise<{ step: PasswordSignInData | null; session: Session | null }> {
    return this._establish(async () => {
      const probe = setSessionProbe()
      const reply = await send(probe)
      if (reply?.twoFactorRedirect) {
        this._requireTokenModeSession(probe, 'step')
        return { step: twoFactorStep(reply.twoFactorMethods), session: null }
      }
      this._requireTokenModeSession(probe, 'session')
      return { step: null, session: await this._remint() }
    })
  }

  /** Re-mints the session from the cookie and caches it when there is one. */
  private async _remint(): Promise<Session | null> {
    const session = await this._sessionFromCookie()
    if (session) await this._saveSession(session)
    return session
  }

  /**
   * In token mode, called right after a call that sets cookies the client needs: throws an
   * {@link AuthSessionMissingError} with code `token_mode_unsupported` when that call's response
   * (`probe`) carried no `X-AmplifyGen3-Set-Session`. The cookies then never reached the jar, so without
   * this the client would go on signed out, or a later step would fail on a missing cookie, with
   * no sign of why. The check is the header's presence, not the jar's contents: every localhost
   * backend shares the default storage key, so the jar may hold another backend's session.
   * `outcome` words the message: after a sign-up the account exists, so an app should not retry
   * into "user already exists".
   */
  private _requireTokenModeSession(probe: SetSessionProbe, outcome: keyof typeof TOKEN_MODE_LEADS): void {
    if (!this.sessionJar || probe.carried !== false) return
    const message =
      `${TOKEN_MODE_LEADS[outcome]} (no ${SET_SESSION_HEADER} header): its auth server predates ` +
      'token mode, or a proxy drops that header. For a local backend from ' +
      '`aws amplifygen3 local run`, update the CLI so it runs a current local backend image.'
    console.warn(`@aws-amplifygen3/auth-js: ${message}`)
    throw new AuthSessionMissingError(message, 'token_mode_unsupported')
  }

  private _claims(token: string): Record<string, any> | null {
    try {
      const { payload } = decodeJWT(token)
      return payload as Record<string, any>
    } catch {
      return null
    }
  }

  private _userFromClaims(claims: Record<string, any> | null, _token: string): User {
    return {
      id: claims?.sub ?? '',
      email: claims?.email,
      name: claims?.name,
      user_metadata: {},
      app_metadata: {},
      aud: 'authenticated',
      role: 'authenticated',
      createdAt: '',
      created_at: '',
    }
  }

  private _mapUser(raw: NonNullable<GetSessionResponse['user']>): User {
    // better-auth parses response bodies with date revival on, so `createdAt` /
    // `updatedAt` arrive as `Date`s, and it stores a user with no picture as `image: null`.
    // `User` declares string timestamps and an optional string `image`, so normalize rather
    // than leak the wire types through the public surface.
    const createdAt = asIsoString(raw.createdAt)
    const updatedAt = asIsoString(raw.updatedAt)
    return {
      id: raw.id,
      email: raw.email,
      name: raw.name,
      image: raw.image ?? undefined,
      emailVerified: raw.emailVerified,
      twoFactorEnabled: raw.twoFactorEnabled,
      user_metadata: {},
      app_metadata: {},
      aud: 'authenticated',
      role: 'authenticated',
      createdAt: createdAt ?? '',
      updatedAt,
      created_at: createdAt ?? '',
      updated_at: updatedAt,
      email_confirmed_at: raw.emailVerified ? (updatedAt ?? createdAt) : undefined,
    }
  }

  /** True when the cached JWT is at or past its expiry, with a small safety margin. */
  private _isExpired(session: Session): boolean {
    if (!session.expires_at) {
      return false
    }
    const EXPIRY_MARGIN_SECONDS = 10
    return session.expires_at - EXPIRY_MARGIN_SECONDS <= Math.floor(Date.now() / 1000)
  }

  /**
   * The upstream better-auth client, for surfaces that want its own idiom
   * (`$fetch`, `$store`) rather than this class's Supabase-shaped methods.
   *
   * @internal
   */
  get _betterAuthClient(): BetterAuthClient {
    return this.betterAuth
  }

  /**
   * In token mode, the root of `callbackURL`'s (or the current page's) origin, marked and carrying
   * the rest of it to go on to (`markCallbackURL`), where the backend redirects back with an
   * `amplifygen3_code` or `amplifygen3_resume`; in cookie mode, `callbackURL` unchanged.
   */
  private _redirectBackURL(callbackURL: string | undefined): string | undefined {
    if (!this.sessionJar || typeof window === 'undefined') return callbackURL
    return markCallbackURL(callbackURL, window.location.href, this.url)
  }

  /**
   * The PKCE challenge binding a redirect sign-in to this browser, in token mode; null in cookie
   * mode. One verifier is kept until a code exchange spends it, so every flow started meanwhile
   * (and every hosted sign-in URL rendered meanwhile) carries the same challenge and any of them
   * can complete. Used by the hosted sign-in URL as well as the OAuth starts.
   *
   * @internal
   */
  _redirectChallenge(): string | null {
    if (!this.sessionJar) return null
    let verifier = this.pkceStore.getItem(this._pkceKey())
    if (!verifier) {
      verifier = createVerifier()
      this.pkceStore.setItem(this._pkceKey(), verifier)
    }
    return challengeOf(verifier)
  }

  /**
   * The hosted sign-in page's redirect URI: in token mode the root of `redirectUri`'s origin,
   * marked, carrying the challenge and `redirectUri`'s path to go on to (`rootLandingURI`);
   * `redirectUri` unchanged in cookie mode.
   *
   * @internal
   */
  _hostedRedirectURI(redirectUri: string): string {
    const challenge = this._redirectChallenge()
    if (challenge === null) return redirectUri
    return rootLandingURI(new URL(redirectUri), challenge)
  }

  /**
   * Start an OAuth flow at `path`. In token mode it asks the backend to park the callback
   * (`amplifygen3Resume`) and keeps the flow's state cookie beside the PKCE verifier, so the
   * resume can send it even from a jar that did not outlive the page. A backend that predates
   * resuming ignores the field and answers with a code, which the challenge binds.
   */
  private async _startOAuth(path: '/sign-in/social' | '/link-social', kind: OAuthFlowKind, body: Record<string, unknown>): Promise<unknown> {
    if (!this.sessionJar) return this._request('POST', path, body)
    let stateLines: string | null = null
    const result = await this._request('POST', path, { ...body, [RESUME_FIELD]: true }, this._challengeHeader(), {
      onResponse: ({ response }) => {
        stateLines = stateCookieLines(setSessionOf(response.headers))
      },
    })
    // Always replaced, so a resume never applies an earlier start's state cookie.
    if (stateLines !== null) {
      const flow: StoredOAuthFlow = { kind, stateLines }
      this.pkceStore.setItem(this._flowKey(), JSON.stringify(flow))
    } else {
      this.pkceStore.removeItem(this._flowKey())
    }
    return result
  }

  /**
   * Resume the OAuth flow the backend parked under `handle`: the backend runs its callback with
   * this client's jar, so the flow's state cookie is checked. Answers the callback's redirect;
   * an `error` on it comes back as the error.
   */
  private async _resumeFlow(
    handle: string,
    cached?: () => void
  ): Promise<{ data: { session: Session | null; redirectTo: string | null }; error: AuthError | null }> {
    const jar = this.sessionJar!
    const flow = this._takeStoredFlow()
    // A link resumes into the session the page already has; without the kept flow, that session says which.
    const newSignIn = flow ? flow.kind === 'sign-in' : !jar.hasSession()
    if (flow) jar.apply(flow.stateLines)
    let redirectTo: string | null = null
    try {
      let session: Session | null
      try {
        session = await this._establish(async () => {
          const body = (await this._request('POST', '/token-mode/resume', { handle })) as { redirectTo?: unknown } | null
          redirectTo = typeof body?.redirectTo === 'string' ? body.redirectTo : null
          await this._removeSession()
          const resumed = await this._readSession()
          if (resumed) await this._saveSession(resumed)
          return resumed
        })
      } finally {
        cached?.()
      }
      const failure = redirectTo === null ? null : new URL(redirectTo).searchParams.get('error')
      if (failure) {
        return { data: { session, redirectTo }, error: new AuthError(`The OAuth flow failed: ${failure}`, 400, failure) }
      }
      if (session && newSignIn) await this._notify('SIGNED_IN', session)
      return { data: { session, redirectTo }, error: null }
    } catch (error) {
      if (error instanceof AuthError) return { data: { session: null, redirectTo }, error }
      throw error
    }
  }

  /** The OAuth flow {@link _startOAuth} kept, removed from storage; null when none is kept. */
  private _takeStoredFlow(): StoredOAuthFlow | null {
    const raw = this.pkceStore.getItem(this._flowKey())
    this.pkceStore.removeItem(this._flowKey())
    if (!raw) return null
    try {
      const flow = JSON.parse(raw) as Partial<StoredOAuthFlow>
      return typeof flow.stateLines === 'string' && (flow.kind === 'sign-in' || flow.kind === 'link')
        ? { kind: flow.kind, stateLines: flow.stateLines }
        : null
    } catch {
      return null
    }
  }

  private _flowKey(): string {
    return `${this.storageKey}:oauth-flow`
  }

  private _challengeHeader(): Record<string, string> | undefined {
    const challenge = this._redirectChallenge()
    return challenge === null ? undefined : { [CODE_CHALLENGE_HEADER]: challenge }
  }

  private _pkceKey(): string {
    return `${this.storageKey}:pkce-verifier`
  }

  /**
   * Starts the page's `?amplifygen3_code=` exchange. The returned promise, which session reads wait
   * for, settles once the exchange's session is cached: before its SIGNED_IN listeners run, so
   * a listener that reads or refreshes the session does not wait on itself.
   */
  private _startRedirectExchange(run: (cached: () => void) => Promise<void>): Promise<void> {
    let cached!: () => void
    const ready = new Promise<void>((resolve) => (cached = resolve))
    // Like any sign-in, an exchange that never answers stops holding reads after the wait limit.
    const deadline = setTimeout(() => cached(), PENDING_SIGN_IN_WAIT_MS)
    ;(deadline as { unref?: () => void }).unref?.()
    void ready.then(() => clearTimeout(deadline))
    void run(cached)
    return ready
  }

  /**
   * Resume the page's `?amplifygen3_resume=` OAuth flow, strip it from the address bar, then go
   * where the backend's callback sends the browser (the flow's callback, new-user or error URL),
   * or, for a callback this client sent as its origin's root, on to the path it carries
   * (`onwardOf`), when that is not this page. A resume the backend refused, or that got no answer,
   * goes on to the path this landing carries, signed in or not, as a code's landing does.
   */
  private async _resumeRedirect(handle: string, cached: () => void): Promise<void> {
    try {
      // The landing's return path, read before the strip removes it from the address bar.
      const back = onwardOf(new URL(window.location.href))
      const here = stripRedirectParams()
      // A jar that does not outlive a load shows the landing's path now, before the resume, so the
      // reads it releases and its SIGNED_IN listeners see that page (`showWithoutLoad`).
      if (!this.jarSurvivesLoad && back !== null && back.href !== here.href) showWithoutLoad(back)
      const { data, error } = await this._resumeFlow(handle, cached)
      if (error) console.warn('@aws-amplifygen3/auth-js: the OAuth flow on this page was not completed', error)
      if (data.redirectTo === null) {
        // Nothing came back, so a page load loses nothing, whatever the jar.
        if (data.session === null && back !== null && back.href !== here.href) navigate(back.href)
      } else {
        const callback = new URL(data.redirectTo)
        deleteLandingParams(callback)
        const to = onwardOf(new URL(data.redirectTo)) ?? callback
        // A jar that does not outlive a load would lose the session the resume just brought, so
        // it shows the page instead of loading it.
        if (to.href !== here.href) {
          if (this.jarSurvivesLoad) navigate(to.href)
          else if (to.href !== window.location.href) showWithoutLoad(to)
        }
      }
    } catch (e) {
      console.warn('@aws-amplifygen3/auth-js: the OAuth flow on this page was not completed', e)
    } finally {
      cached()
      this.redirectExchange = null
    }
  }

  /**
   * Exchange the page's `?amplifygen3_code=` and strip it from the address bar, then go on to the
   * page's return path (`returnTargetOf`), signed in or not: the backend hands a code only to the
   * origin's root.
   */
  private async _exchangeRedirectCode(code: string, cached: () => void): Promise<void> {
    try {
      const back = returnTargetOf(new URL(window.location.href))
      // Inside the try: if the browser refuses the URL rewrite, the exchange still runs and the
      // reads waiting on it are still released.
      const here = stripRedirectParams()
      const goesOn = back !== null && back.href !== here.href
      // A jar that does not outlive a load would lose the session the exchange brings, so it shows
      // the page now instead of loading it after: the reads the exchange releases and its
      // SIGNED_IN listeners then see that page (`showWithoutLoad`).
      const shown = goesOn && !this.jarSurvivesLoad
      if (shown) showWithoutLoad(back)
      const { error } = await this._exchangeCode(code, cached)
      // The page stays signed out; the app sees that from getSession like any signed-out load.
      if (error) console.warn('@aws-amplifygen3/auth-js: the sign-in code on this page was not redeemed', error)
      // Asked again: a custom store can switch to memory during the exchange.
      if (goesOn && !shown) {
        if (this.jarSurvivesLoad) navigate(back.href)
        else showWithoutLoad(back)
      }
    } catch (e) {
      console.warn('@aws-amplifygen3/auth-js: the sign-in code on this page was not redeemed', e)
    } finally {
      cached()
      this.redirectExchange = null
    }
  }

  /**
   * Issues a request against the auth server through the upstream better-auth
   * client's configured fetch.
   *
   * Upstream owns the base URL, `credentials: 'include'`, JSON parsing, and the
   * `{ data, error }` envelope; {@link unwrap} turns a non-2xx into the
   * {@link AuthError} throw this class's methods catch. A request with no response
   * arrives as an {@link AuthRetryableFetchError} with status 0 (`withNetworkFailure`),
   * which better-fetch rethrows, so those methods catch it too.
   *
   * Every body is date-normalized here rather than at each caller: upstream revives
   * ISO-8601 strings into `Date`s, and the entities returned through this path
   * (`UserSession`, `UserAccount`, `Passkey`) all declare those fields as `string`.
   * `probe`, when given, records whether this call's response carried `X-AmplifyGen3-Set-Session`.
   */
  private async _request(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    headers?: Record<string, string>,
    probe?: SetSessionProbe
  ): Promise<unknown> {
    const result = (await this.betterAuth.$fetch(path, {
      method,
      ...(headers ? { headers } : {}),
      ...(probe ? { onResponse: probe.onResponse } : {}),
      // A GET carries no body; better-fetch would otherwise serialize one.
      ...(method === 'POST' ? { body: body ?? {} } : {}),
    })) as BetterAuthResult
    return normalizeRevivedDates(unwrap(result))
  }

  /**
   * After a single-session revoke, checks whether the cached session survived.
   *
   * The cached JWT carries no BetterAuth session token, so the client cannot tell
   * whether the revoked token was its own; it re-mints from the cookie instead. A
   * failed re-mint drops the cached session, so the next {@link getSession}
   * re-derives rather than serving a JWT for a possibly revoked session. It does NOT
   * emit `SIGNED_OUT`: the sign-out was never confirmed, so firing the event would
   * mislead listeners when the revoked session belonged to another device.
   */
  private async _resyncAfterRevoke(): Promise<void> {
    if (!this.currentSession) {
      return
    }
    let session: Session | null
    try {
      session = await this._sessionFromCookie()
    } catch {
      // Drop the cached JWT: it may belong to the session just revoked, and serving it
      // would hand out an account-bearing token the server no longer honours.
      await this._removeSession()
      return
    }
    if (session) {
      await this._saveSession(session)
    } else {
      await this._removeSession()
      await this._notify('SIGNED_OUT', null)
    }
  }

  /** Caches the minted session in memory (the only place a JWT is held). */
  private async _saveSession(session: Session): Promise<void> {
    this.currentSession = session
    this.sessionVersion++
  }

  /** Drops the cached session; the next {@link getSession} re-derives it from the cookie. */
  private async _removeSession(): Promise<void> {
    this.currentSession = null
    this.sessionVersion++
  }

  /**
   * Runs a sign-in or token exchange as one {@link getSession} waits for. `work` makes the
   * server calls and caches the session it gets; the caller notifies listeners only after this
   * settles, so a listener that reads the session never waits on its own sign-in.
   */
  private _establish<T>(work: () => Promise<T>): Promise<T> {
    const run = work()
    // The entry settles when the sign-in does, or PENDING_SIGN_IN_WAIT_MS after it started,
    // whichever is first: a sign-in that never answers holds up only the reads made in that
    // window, never one for longer, and never every read for the rest of the client's life.
    let deadline: ReturnType<typeof setTimeout> | undefined
    const entry = Promise.race([
      run.then(
        () => undefined,
        () => undefined
      ),
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, PENDING_SIGN_IN_WAIT_MS)
        // Never keeps a Node process alive on its own.
        ;(deadline as { unref?: () => void }).unref?.()
      }),
    ])
    this.pendingSignIns.add(entry)
    void entry.then(() => {
      clearTimeout(deadline)
      this.pendingSignIns.delete(entry)
    })
    return run
  }

  /**
   * Waits for the sign-ins in flight, each at most until {@link PENDING_SIGN_IN_WAIT_MS} after
   * it started (see {@link _establish}). With none in flight it returns at once, so a
   * signed-out client's request goes out as `anon` unhindered.
   */
  private async _awaitPendingSignIns(): Promise<void> {
    if (this.pendingSignIns.size > 0) {
      await Promise.all([...this.pendingSignIns])
    }
  }

  /**
   * Reads the cookie session for {@link getSession} and `_sessionAfterRefusal`, sharing one
   * read among concurrent callers. When a sign-in or sign-out finished while the read was out,
   * its session wins: the read neither caches nor returns what it saw, so it cannot clear a new
   * session or hand back one a sign-out dropped.
   *
   * A read that finds no session while this client held one emits `SIGNED_OUT`: the session ended
   * somewhere else (it expired, was revoked, or its backend was recreated). The event fires once
   * the read is no longer shared, so a listener that reads the session starts a read of its own
   * instead of waiting on this one. It is not announced to other tabs: each finds out from its own
   * session.
   */
  private _sharedSessionRead(): Promise<Session | null> {
    if (!this.sessionRead) {
      const version = this.sessionVersion
      const held = this.currentSession !== null
      const superseded = async () => {
        // A sign-in or sign-out changed the session during the read: its session is the
        // answer, once any sign-in that started meanwhile has finished.
        await this._awaitPendingSignIns()
        return { session: this.currentSession, ended: false }
      }
      const read = (async () => {
        let session: Session | null
        try {
          session = await this._sessionFromCookie()
        } catch (error) {
          if (this.sessionVersion !== version) return superseded()
          throw error
        }
        if (this.sessionVersion !== version) return superseded()
        if (session) {
          await this._saveSession(session)
        } else {
          await this._removeSession()
        }
        return { session, ended: held && !session }
      })()
      const clear = () => {
        if (this.sessionRead === shared) this.sessionRead = null
      }
      const shared: Promise<Session | null> = read.then(
        async ({ session, ended }) => {
          clear()
          if (ended) await this._notify('SIGNED_OUT', null, false)
          return session
        },
        (error: unknown) => {
          clear()
          throw error
        }
      )
      this.sessionRead = shared
    }
    return this.sessionRead
  }

  /**
   * Tells this client's listeners about `event` and, when `announce` is set, this app's other
   * tabs. Only a change this tab made is announced: one it learned of (from a peer tab, or by
   * finding its session gone) is not, since each tab reads its own session.
   */
  private async _notify(
    event: AuthChangeEvent,
    session: Session | null,
    announce = true
  ): Promise<void> {
    // A landing's second step is done, or moot, once the page has a session on this backend: for
    // every client of it on the page.
    if (event === 'SIGNED_IN') pageLanding?.settled.add(this.url)
    for (const callback of this.stateChangeListeners.values()) {
      try {
        await callback(event, session)
      } catch (e) {
        console.warn('@aws-amplifygen3/auth-js: onAuthStateChange listener threw', e)
      }
    }
    // TOKEN_REFRESHED stays local: each tab mints its own JWT from the shared cookie.
    if (announce && this.authChannel && PEER_EVENTS.has(event)) {
      try {
        this.authChannel.postMessage({ type: event })
      } catch {
        // A closed channel (the page is unloading) has no one left to tell.
      }
    }
  }

  /**
   * Another tab of this app changed the shared cookie session. Its JWT is not sent; this tab
   * drops its cached one and re-derives from the cookie, so it ends up exactly where a reload
   * would put it.
   */
  private async _onPeerAuthEvent(data: unknown): Promise<void> {
    const type = (data as { type?: unknown } | null)?.type
    if (typeof type !== 'string' || !PEER_EVENTS.has(type as AuthChangeEvent)) return
    if (type === 'SIGNED_OUT') {
      // Always drop the session, so a read already out cannot cache what the sign-out ended;
      // notify only when this tab held one.
      const hadSession = this.currentSession !== null
      await this._removeSession()
      if (hadSession) await this._notify('SIGNED_OUT', null, false)
      return
    }
    // SIGNED_IN / USER_UPDATED: re-mint from the cookie, tracked from the moment the cached
    // session is dropped, so no read sees the gap as signed out.
    const session = await this._establish(async () => {
      await this._removeSession()
      return this._remint().catch(() => null)
    })
    if (!session) return
    await this._notify(type as AuthChangeEvent, session, false)
  }
}

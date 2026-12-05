import BackendAuthClient from '../BackendAuthClient'
import { type AuthError } from '../lib/errors'
import { AuthUnknownError } from '../lib/errors'
import { isAuthError } from '../lib/errors'
import { noResponseError } from '../lib/errors'
import type { BackendAuthClientOptions } from '../lib/types'
import type { PasswordSignInData } from '../lib/types'
import type { Session } from '../lib/types'
import type { User } from '../lib/types'
import { createStore } from './session-store'
import { INITIAL_SESSION_STATE } from './session-store'
import { isServer } from './session-store'
import { type SessionState } from './session-store'
import { type Store } from './session-store'

/** Options for {@link ReactiveAuth}: either an existing client or the options to build one. */
export interface ReactiveAuthOptions extends BackendAuthClientOptions {
  /**
   * An existing {@link BackendAuthClient} to wrap. When given, the transport
   * options above are ignored — the passed client owns them. Lets the composed
   * client and the reactive surfaces share one underlying client (and therefore
   * one cached session and one set of `onAuthStateChange` listeners).
   */
  client?: BackendAuthClient
  /**
   * Schedule an initial session fetch on construction (browser only; never on
   * the server). Defaults to `true`. Set `false` to control the first fetch
   * yourself. Mirrors better-auth's `onMount` + `setTimeout(fetchSession, 0)`.
   */
  fetchOnInit?: boolean
}

/**
 * The neutral, framework-free reactive engine over {@link BackendAuthClient}.
 *
 * It owns exactly one {@link SessionState} store and keeps it in lockstep with
 * the underlying client: every mutation (`signInEmail`, `signUpEmail`,
 * `signOut`, `refetch`) calls the corresponding `BackendAuthClient` method and
 * then writes the result into the store. The better-auth-idiom client and the React
 * `useSession` hook both observe this one store, so the two surfaces cannot
 * disagree about the session by construction.
 *
 * It also subscribes to the client's own `onAuthStateChange`, so a session
 * change driven imperatively (e.g. a direct `BackendAuthClient.signOut()` on a
 * shared client, or a `TOKEN_REFRESHED`) still flows into the reactive store.
 *
 * SSR: on the server no initial fetch is scheduled and the store holds
 * {@link INITIAL_SESSION_STATE}. This class is framework-agnostic — it imports no
 * React — so it is safe to load from any of the package's non-React subpaths.
 */
export class ReactiveAuth {
  /** The wrapped auth client. Exposed so `$fetch`-style passthroughs can reuse its transport. */
  readonly client: BackendAuthClient

  private readonly store: Store<SessionState>
  private unsubscribeClient: (() => void) | null = null
  // True when this instance constructed `client` (no `options.client`), so dispose() may close it.
  private readonly ownsClient: boolean
  private initFetchTimer: ReturnType<typeof setTimeout> | null = null

  // Monotonic request counter for last-started-wins ordering. Every store-writing
  // read/mutation claims an epoch at entry; a claim supersedes all earlier ones.
  // After its await settles, a read only writes the store if its epoch is still
  // current — so a slower earlier request (e.g. the mount-time refetch) can never
  // clobber the result of a newer one (e.g. a user-triggered signOut).
  private epoch = 0

  // Depth of ReactiveAuth-driven client calls currently in flight. BackendAuthClient
  // fires onAuthStateChange (`_notify`) synchronously from inside signIn/signUp/
  // signOut, so the bridge listener would otherwise write the store a second time
  // for our own mutations — and a slow, superseded mutation's late `_notify` could
  // resurrect its result over a newer one. While this is > 0, the bridge defers to
  // the epoch-guarded write the driving method performs.
  private selfDrivenDepth = 0

  constructor(options: ReactiveAuthOptions = {}) {
    this.ownsClient = !options.client
    this.client = options.client ?? new BackendAuthClient(options)
    // On the server the store keeps the seeded state, which the first client render shares, so
    // hydration agrees; the browser reads the hint from storage before any request.
    this.store = createStore<SessionState>(
      isServer()
        ? { ...INITIAL_SESSION_STATE }
        : { ...INITIAL_SESSION_STATE, likelySignedIn: this.client.hasStoredSession() }
    )

    // Bridge imperative auth-state changes into the reactive store. Skipped on
    // the server, which renders once and has no long-lived client.
    if (!isServer()) {
      const {
        data: { subscription },
      } = this.client.onAuthStateChange((event, session) => {
        // Mirror real transitions (SIGNED_IN / SIGNED_OUT / TOKEN_REFRESHED)
        // from *imperative* callers into the store, never triggering I/O.
        // INITIAL_SESSION is deliberately ignored: it carries only the cached
        // session (null until something fetches) and would flip isPending to
        // false before our own initial refetch runs, causing a loading flash.
        if (event === 'INITIAL_SESSION') {
          return
        }
        // Ignore events fired by ReactiveAuth's own in-flight mutations: those
        // are already handled by the epoch-guarded write in the driving method.
        // Writing here too would double-write and could resurrect a superseded
        // result (a slow sign-in's late SIGNED_IN landing after a newer signOut).
        if (this.selfDrivenDepth > 0) {
          return
        }
        // A genuine external transition (e.g. a direct BackendAuthClient.signOut()
        // on a shared client) claims its own epoch so it participates in the same
        // last-started-wins ordering as everything else.
        this.writeSession(session, ++this.epoch)
      })
      this.unsubscribeClient = subscription.unsubscribe

      if (options.fetchOnInit ?? true) {
        // Defer to a macrotask so subscribers registered synchronously after
        // construction see the pending state first, matching better-auth. The
        // id is retained so dispose() can cancel a still-pending fetch (e.g. an
        // instance constructed and disposed within the same tick, as in React
        // strict-mode double-mount) before it hits the network.
        this.initFetchTimer = setTimeout(() => {
          this.initFetchTimer = null
          void this.refetch()
        }, 0)
      }
    }
  }

  /** The reactive store framework adapters bind to. */
  getStore(): Store<SessionState> {
    return this.store
  }

  /** The current snapshot without subscribing. */
  getState(): SessionState {
    return this.store.get()
  }

  /**
   * Re-reads the session from the server and updates the store. It reuses the
   * cached JWT while that is still valid, and otherwise mints a new one from the
   * cookie. Sets `isRefetching` while a prior value is shown and `isPending` only
   * for the very first load. Never rejects: a failed read sets the store's `error`
   * and keeps the prior `data`.
   */
  async refetch(): Promise<SessionState> {
    const claim = ++this.epoch
    const prev = this.store.get()
    this.store.set({
      ...prev,
      isPending: prev.data === null,
      isRefetching: prev.data !== null,
      error: null,
    })
    try {
      const { data, error, userFromServer } = await this.client._getSessionForStore()
      if (error) {
        this.writeError(error, claim)
      } else {
        // Like better-auth's session read, take the user from the server's record
        // (`/get-session`), falling back to the session's user if that read fails. A session
        // the client read from the cookie just now already carries that record, so only a
        // reused JWT (or a read whose get-session failed) needs the extra read; skipping it
        // keeps a page load at two round trips rather than three.
        let session = data.session
        if (session && !userFromServer) {
          const fresh = await this.client.getUser().catch(() => null)
          if (fresh?.data.user) session = { ...session, user: fresh.data.user }
        }
        this.writeSession(session, claim)
      }
    } catch (err) {
      // BackendAuthClient.getSession returns every AuthError, a request with no
      // response included, as `{ error }`; anything else it throws (a custom
      // fetch's own bug, say) is caught here so the loading flags always clear — otherwise the
      // store stays stuck pending, and the mount-time `void this.refetch()`
      // (which attaches no rejection handler) would emit an unhandled rejection.
      // The store has no caller to rethrow to, so it reports the failure as its
      // `error`; a `null` error here would read as signed out.
      this.writeError(toStoreError(err), claim)
    }
    // Return the resulting snapshot (the current store state, whether this write
    // was applied or superseded) so callers always observe a consistent value.
    return this.store.get()
  }

  /**
   * Returns the current session, reading from the underlying client. Unlike
   * {@link refetch} this does not flip `isPending`/`isRefetching`; it is the
   * imperative read used by `getSession()`-style callers.
   */
  async getSession(): Promise<{ data: { session: Session | null }; error: AuthError | null }> {
    const claim = ++this.epoch
    const result = await this.client.getSession()
    if (result.error) {
      this.writeError(result.error, claim)
    } else {
      this.writeSession(result.data.session, claim)
    }
    return result
  }

  /**
   * For a data client that sends this session's JWT: call it when the backend refused `token`
   * as a credential, before the request reached the database. It resolves the session to send
   * with instead, and writes it to the store:
   *
   * - a live cookie session: a fresh JWT, minted and cached;
   * - no session: `null`, the store reads signed out, and `SIGNED_OUT` is emitted;
   * - a JWT already replaced: the current session, with no request.
   *
   * Concurrent calls for one JWT share one cookie read. A read that fails (a refused `apikey`,
   * the auth server or its database unreachable) rejects and sets the store's `error`, keeping
   * its `data` and the cached session, as {@link refetch} does.
   */
  async sessionAfterRefusal(token: string): Promise<Session | null> {
    const claim = ++this.epoch
    try {
      const session = await this.client._sessionAfterRefusal(token)
      this.writeSession(session, claim)
      return session
    } catch (err) {
      this.writeError(toStoreError(err), claim)
      throw err
    }
  }

  /**
   * Signs in with email + password (`POST /auth/sign-in/email` then the token
   * exchange), updating the store to the resulting session or error.
   */
  async signInEmail(credentials: { email: string; password: string }): Promise<{
    data: PasswordSignInData
    error: AuthError | null
  }> {
    const claim = ++this.epoch
    const result = await this.runSelfDriven(() => this.client.signInWithPassword(credentials))
    if (result.error) {
      this.writeError(result.error, claim)
    } else {
      this.writeSession(result.data.session, claim)
    }
    return result
  }

  /**
   * Registers a new user (`POST /auth/sign-up/email`), which also establishes
   * the cookie session, updating the store accordingly.
   */
  async signUpEmail(credentials: {
    email: string
    password: string
    name?: string
    callbackURL?: string
  }): Promise<{
    data: { user: User | null; session: Session | null }
    error: AuthError | null
  }> {
    const claim = ++this.epoch
    const result = await this.runSelfDriven(() => this.client.signUp(credentials))
    if (result.error) {
      this.writeError(result.error, claim)
    } else {
      this.writeSession(result.data.session, claim)
    }
    return result
  }

  /** Signs out (`POST /auth/sign-out`) and clears the store. */
  async signOut(): Promise<{ error: AuthError | null }> {
    const claim = ++this.epoch
    const result = await this.runSelfDriven(() => this.client.signOut())
    // signOut clears the local session even when the server call fails, so the
    // store must reflect signed-out regardless of `result.error`. Guard on the
    // epoch so a slower in-flight read cannot later resurrect the session.
    if (this.writeSession(null, claim) && result.error) {
      this.store.set({ ...this.store.get(), error: result.error })
    }
    return result
  }

  /**
   * Releases the `onAuthStateChange` bridge, cancels a still-pending mount-time
   * fetch, and closes the cross-tab channel of a client this instance created (a
   * caller-supplied `client` is left open). Idempotent.
   */
  dispose(): void {
    if (this.initFetchTimer !== null) {
      clearTimeout(this.initFetchTimer)
      this.initFetchTimer = null
    }
    this.unsubscribeClient?.()
    this.unsubscribeClient = null
    if (this.ownsClient) {
      this.client.close()
    }
  }

  /**
   * Runs a client call that fires `onAuthStateChange` synchronously (signIn/
   * signUp/signOut), suppressing the bridge listener for its duration so our own
   * mutations are written once, through the epoch-guarded path, rather than also
   * via the bridge. Supports re-entrancy via a depth counter.
   */
  private async runSelfDriven<T>(fn: () => Promise<T>): Promise<T> {
    this.selfDrivenDepth++
    try {
      return await fn()
    } finally {
      this.selfDrivenDepth--
    }
  }

  /**
   * True when `claim` is still the current epoch (or no claim was made). A
   * superseded claim means a newer read/mutation has since started, so this
   * stale result must not touch the store.
   */
  private isCurrent(claim?: number): boolean {
    return claim === undefined || claim === this.epoch
  }

  /**
   * Writes the resolved session to the store, unless `claim` has been superseded
   * by a newer request. Returns whether the write was applied.
   */
  private writeSession(session: Session | null, claim?: number): boolean {
    if (!this.isCurrent(claim)) {
      return false
    }
    this.store.set({
      data: session ? { session, user: session.user } : null,
      isPending: false,
      isRefetching: false,
      error: null,
      likelySignedIn: session !== null,
    })
    return true
  }

  /**
   * Writes an error to the store, unless `claim` has been superseded by a newer
   * request. Returns whether the write was applied.
   */
  private writeError(error: AuthError, claim?: number): boolean {
    if (!this.isCurrent(claim)) {
      return false
    }
    this.store.set({
      ...this.store.get(),
      isPending: false,
      isRefetching: false,
      error,
    })
    return true
  }
}

/**
 * The store's `error` for a session read that threw instead of returning `{ error }`.
 *
 * Like better-auth's session query, a thrown value becomes the store's `error` and the prior
 * `data` stays. The client already returns a request that got no response as `{ error }`
 * (lib/better-auth-client.ts `withNetworkFailure`), so this is a last guard: an AuthError
 * passes through, a request with no response becomes an {@link AuthRetryableFetchError} with
 * status 0 ({@link noResponseError}), and any other thrown value an {@link AuthUnknownError}
 * with the value as `originalError` and `cause`.
 *
 * It never throws, because it runs in the catch that clears `refetch`'s loading flags.
 */
function toStoreError(err: unknown): AuthError {
  if (isAuthError(err)) {
    return err
  }
  const noResponse = noResponseError(err)
  if (noResponse) return noResponse
  let text: string
  try {
    const message = (err as { message?: unknown } | null)?.message
    text = typeof message === 'string' ? message : String(err)
  } catch {
    text = Object.prototype.toString.call(err)
  }
  const error = new AuthUnknownError(text, err)
  error.cause = err
  return error
}

/**
 * Token mode: the browser client keeps the backend's auth cookies itself.
 *
 * A browser app on another site cannot keep the backend's session cookie: it is third-party to
 * the app, so Chrome drops the default `SameSite=Lax` cookie on a cross-site fetch and Safari and
 * Firefox block it even as `SameSite=None`. In token mode the client stores the cookies the
 * backend sets (its "jar") and sends them in a header instead, so the session works on every
 * browser and frontend host with no proxy:
 *
 *   - every `/auth/*` request carries `X-AmplifyGen3-Session` (the jar) and no browser cookies
 *     (`credentials: 'omit'`); the backend turns the header into its cookies;
 *   - the backend returns the cookies it would have set in `X-AmplifyGen3-Set-Session`, which the
 *     client applies to the jar (a cookie with `Max-Age=0` is removed);
 *   - a redirect flow (magic link, email verification) cannot carry a header, so the client sends
 *     the root of its callback URL's origin, marked `amplifygen3_mode=token`, with the rest of the
 *     URL in `amplifygen3_return` ({@link rootLandingURI}); the backend redirects back to the root
 *     with a single-use `amplifygen3_code`, which the client exchanges for the jar before going on
 *     to that path ({@link returnTargetOf}). The backend hands a code only to the root, so whoever
 *     asks for a flow cannot choose the page a code lands on;
 *   - an OAuth flow (sign-in, linking) starts with `amplifygen3Resume`: the backend parks the
 *     provider's callback and redirects back to the root with a single-use `amplifygen3_resume`,
 *     which the client resumes with the jar before going on. The jar holds the flow's state
 *     cookie, so only the client that started a flow can finish it. The start also carries a PKCE
 *     S256 challenge, for a backend that predates resuming and answers with a code.
 *
 * The cost: the jar is page-readable storage (a script-written cookie on the app's host by default), so
 * script injected into the app can read the session, which it cannot do with the backend's HTTP-only cookie. A backend on
 * the page's own host avoids this; cookie mode is the default there (`defaultAuthMode`).
 */

import { stringToBase64URL } from './base64url'
import { SESSION_COOKIE_NAMES } from './constants'
import { browserCookieStorage } from './session-cookie'
import { CHUNK_LENGTH } from './session-cookie'
import { CookieStorage } from './session-cookie'
import { fromBase64Url } from './session-cookie'

/** Request header carrying the jar; its presence selects token mode on the backend. */
export const SESSION_HEADER = 'X-AmplifyGen3-Session'
/** Response header carrying the cookies the backend set, as a JSON array of Set-Cookie lines. */
export const SET_SESSION_HEADER = 'X-AmplifyGen3-Set-Session'
/** Request header carrying the PKCE S256 challenge on an OAuth start. */
export const CODE_CHALLENGE_HEADER = 'X-AmplifyGen3-Code-Challenge'
/** Query marker on a callback URL asking the backend for a code on the redirect back. */
export const TOKEN_MODE_MARKER = 'amplifygen3_mode'
/** Query parameter carrying the single-use code on the redirect back. */
export const CODE_PARAM = 'amplifygen3_code'
/** Body field on an OAuth start asking the backend to park the callback for this client to resume. */
export const RESUME_FIELD = 'amplifygen3Resume'
/** Query parameter carrying the single-use handle of a parked OAuth callback on the redirect back. */
export const RESUME_PARAM = 'amplifygen3_resume'
/** Query parameter carrying the PKCE challenge on a hosted sign-in page's redirect URI. */
export const CHALLENGE_PARAM = 'amplifygen3_challenge'
/**
 * Query parameter carrying, on a token-mode callback or hosted sign-in redirect URI, the path the
 * app means to reach, in base64url: the backend hands the code to the origin's root, and the client
 * goes on from there. Base64url because the backend's magic-link verify decodes its callback URL
 * once more than the router does, which would split a percent-encoded path at its `&` and `#`.
 */
export const RETURN_PARAM = 'amplifygen3_return'
/** What a token-mode landing carries in its query beside a code or resume handle. */
export const LANDING_PARAMS = [TOKEN_MODE_MARKER, CHALLENGE_PARAM, RETURN_PARAM] as const

/** The set-session value of a response; null when it carries none. */
export function setSessionOf(headers: Headers): string | null {
  return headers.get(SET_SESSION_HEADER)
}

/** The single-use code on `url`; null when it carries none. */
export function codeOf(url: URL): string | null {
  return url.searchParams.get(CODE_PARAM) || null
}

/** The single-use resume handle on `url`; null when it carries none. */
export function resumeOf(url: URL): string | null {
  return url.searchParams.get(RESUME_PARAM) || null
}

/**
 * The path a token-mode landing on `page` goes on to, as a URL on `page`'s origin, without a
 * code or resume handle of its own; null when `page` names none, or names anything but a path on
 * its own origin: {@link RETURN_PARAM} must be base64url of text that starts with a single `/`,
 * holds no backslash or control character (which the URL parser turns into a slash or drops), and
 * stays on the origin, as a path that does not start with `//`, once resolved. This is the check
 * that decides where the browser goes: a current backend already drops a value that is no path on
 * the origin, an older one passes the link's value through as written.
 */
export function returnTargetOf(page: URL): URL | null {
  const encoded = page.searchParams.get(RETURN_PARAM)
  const value = encoded === null ? null : fromBase64Url(encoded)
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses
  if (value === null || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) {
    return null
  }
  let target: URL
  try {
    target = new URL(value, page.origin)
  } catch {
    return null
  }
  if (target.origin !== page.origin || target.pathname.startsWith('//')) return null
  if (target.searchParams.has(CODE_PARAM) || target.searchParams.has(RESUME_PARAM)) deleteCodes(target)
  return target
}

/**
 * Where a redirect sign-in that came back to `landing` goes on to: its return path
 * ({@link returnTargetOf}), with the landing's `error` when it carries one; null when it names none.
 */
export function onwardOf(landing: URL): URL | null {
  const back = returnTargetOf(landing)
  const error = landing.searchParams.get('error')
  if (back !== null && error !== null) back.searchParams.set('error', error)
  return back
}

/** Remove the single-use code and resume handle from `url`. */
export function deleteCodes(url: URL): void {
  url.searchParams.delete(CODE_PARAM)
  url.searchParams.delete(RESUME_PARAM)
}

/** Remove the {@link LANDING_PARAMS} from `url`. */
export function deleteLandingParams(url: URL): void {
  for (const name of LANDING_PARAMS) url.searchParams.delete(name)
}

/**
 * The OAuth state cookie lines of a set-session value (BetterAuth names it `<prefix>.state`), as
 * a set-session value; null when it has none. Kept beside the PKCE verifier, so a jar that does not
 * outlive the page (`memory`) can still resume the flow after the provider's redirect.
 */
export function stateCookieLines(headerValue: string | null): string | null {
  if (!headerValue) return null
  let lines: unknown
  try {
    lines = JSON.parse(headerValue)
  } catch {
    return null
  }
  if (!Array.isArray(lines)) return null
  const state = lines.filter(
    (line): line is string => typeof line === 'string' && /\.state$/.test(line.split('=')[0].trim())
  )
  return state.length === 0 ? null : JSON.stringify(state)
}

/**
 * Where the client keeps the jar. `cookie`, the default, puts it in a first-party cookie on the
 * app's host, which the app's server reads (`lib/session-cookie.ts`); `localStorage` keeps it from
 * the app's server, and `sessionStorage` and `memory` narrow its life.
 */
export type SessionStorageChoice =
  | 'localStorage'
  | 'sessionStorage'
  | 'memory'
  | 'cookie'
  | StorageLike

/**
 * The subset of the Web Storage API the client uses, so an app can supply its own store.
 * `getItem` must be synchronous, as `localStorage`'s is: one that returns a Promise (an `async`
 * function, or a wrapper over AsyncStorage or IndexedDB) cannot be read in time, so the client
 * warns and keeps the session in memory for the page instead. `setItem` and `removeItem` may
 * return a Promise (a write-behind cache); the client does not await it, and warns once if it
 * rejects.
 */
export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** A Storage held in memory: the fallback when the chosen storage is unavailable. */
export class MemoryStorage implements StorageLike {
  private readonly items = new Map<string, string>()
  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value)
  }
  removeItem(key: string): void {
    this.items.delete(key)
  }
}

/**
 * Resolve a storage choice to a usable store. A named Web Storage that is missing or refuses a
 * write (Safari private mode, a sandboxed iframe, blocked site data), or `cookie` on a page whose
 * cookies are blocked, falls back to memory for this page, with a console warning, rather than
 * failing sign-in.
 *
 * No choice is the default, a {@link DefaultJarStore}: the cookie, so a server-rendering app's
 * server sees the session with no option set, with `localStorage` for a jar too large for one
 * cookie. A page whose cookies are blocked gets `localStorage` instead, without a warning, since
 * the session still survives a reload there.
 */
export function resolveStorage(choice?: SessionStorageChoice): StorageLike {
  if (choice === undefined) {
    const cookie = browserCookieStorage()
    const localStore = webStorage('localStorage')
    if (!cookie) return localStore ?? unavailable('localStorage')
    return new DefaultJarStore(cookie, localStore)
  }
  if (typeof choice === 'object') return synchronousStore(choice)
  if (choice === 'memory') return new MemoryStorage()
  if (choice === 'cookie') return browserCookieStorage() ?? unavailable(choice)
  return webStorage(choice) ?? unavailable(choice)
}

/** The named Web Storage, or null when it is missing or refuses a write. */
function webStorage(choice: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    const store = (globalThis as Record<string, unknown>)[choice] as Storage | undefined
    if (!store) return null
    const probe = '__auth_js_storage_probe__'
    store.setItem(probe, '1')
    store.removeItem(probe)
    return store
  } catch {
    return null
  }
}

/**
 * The store when no `sessionStore` is set: the jar in one cookie on the app's host, so the app's
 * server sees the session, and in `overflow` (`localStorage`) when it does not fit one cookie.
 * Every request to the app's host carries the cookie, so it is capped at one cookie
 * ({@link CHUNK_LENGTH} characters) rather than chunked: a large jar, chunked, could push the
 * request past a server's header limit (431). A jar in `overflow` still signs the browser in, but
 * the app's server does not see it; the client warns once when that happens. A jar lives in one
 * place: each write removes the other copy, and a cookie the browser dropped without an error is
 * caught by reading it back. Without `overflow` the cookie is chunked, as with `'cookie'`. A jar
 * neither `overflow` nor the chunked cookies hold (too large, or dropped) is kept in memory for
 * this page, with a warning, so a write never throws out of sign-in.
 */
export class DefaultJarStore implements StorageLike {
  private warned = false
  private warnedMemory = false
  private readonly memory = new Map<string, string>()

  constructor(
    private readonly cookie: CookieStorage,
    private readonly overflow: Storage | null
  ) {}

  getItem(key: string): string | null {
    // The cookie first: the app's server may have rewritten it (`createServerAuth` setCookies).
    return this.cookie.getItem(key) ?? this.overflowGet(key) ?? this.memory.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.memory.delete(key)
    if (!this.overflow) return this.chunkedOrMemory(key, value)
    const fits = fitsOneCookie(value)
    if (fits) {
      this.cookie.setItem(key, value)
      if (this.cookie.getItem(key) === value) return this.overflowRemove(key)
    }
    try {
      this.overflow.setItem(key, value)
    } catch {
      // localStorage is full: keep the jar in chunked cookies rather than lose it.
      return this.chunkedOrMemory(key, value)
    }
    if (!fits) this.warnOnce(value)
    this.cookie.removeItem(key)
  }

  removeItem(key: string): void {
    this.cookie.removeItem(key)
    this.overflowRemove(key)
    this.memory.delete(key)
  }

  /** Whether a jar is held in memory, so it will not survive a page load. */
  get inMemory(): boolean {
    return this.memory.size > 0
  }

  /**
   * The jar in chunked cookies, read back as `setItem` does, or in memory for this page when it
   * is too large for them or the browser dropped them. Either way it is the only copy.
   */
  private chunkedOrMemory(key: string, value: string): void {
    try {
      this.cookie.setItem(key, value)
      if (this.cookie.getItem(key) === value) return this.overflowRemove(key)
    } catch {
      // Too large for the cookie store: kept in memory below.
    }
    this.cookie.removeItem(key)
    this.overflowRemove(key)
    this.memory.set(key, value)
    if (this.warnedMemory) return
    this.warnedMemory = true
    console.warn(
      `[auth-js] The session (${stringToBase64URL(value).length} characters) could not be kept ` +
        'in localStorage or the cookie store; keeping it in memory for this page. It will not ' +
        'survive a reload.'
    )
  }

  /**
   * Settle a jar found in `overflow` with no cookie copy: an earlier default's `localStorage` jar,
   * or one that did not fit. It moves into the cookie if it fits; a cookie copy wins over it.
   */
  adoptOverflow(key: string): void {
    const value = this.overflowGet(key)
    if (value === null) return
    if (this.cookie.getItem(key) !== null) return this.overflowRemove(key)
    if (fitsOneCookie(value)) this.setItem(key, value)
  }

  private overflowGet(key: string): string | null {
    try {
      return this.overflow?.getItem(key) ?? null
    } catch {
      return null
    }
  }

  private overflowRemove(key: string): void {
    try {
      this.overflow?.removeItem(key)
    } catch {
      // A copy left behind is read only when there is no cookie, and replaced on the next write.
    }
  }

  private warnOnce(value: string): void {
    if (this.warned) return
    this.warned = true
    console.warn(
      `[auth-js] The session (${stringToBase64URL(value).length} characters) does not fit one cookie ` +
        `(${CHUNK_LENGTH}); keeping it in localStorage, so the app's server will not see it. ` +
        "Set sessionStore: 'cookie' to send it to the server in several cookies."
    )
  }
}

/** Whether a jar fits one cookie of the cookie store. */
function fitsOneCookie(value: string): boolean {
  return stringToBase64URL(value).length <= CHUNK_LENGTH
}

/** Memory, with a warning, for a store the page cannot use. */
function unavailable(choice: string): StorageLike {
  console.warn(
    `[auth-js] ${choice} is unavailable; keeping the session in memory for this page. ` +
      'It will not survive a reload.'
  )
  return new MemoryStorage()
}

/** Whether a value is Promise-like: what an `async` store method returns. */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

/**
 * An app's own store, guarded against an asynchronous `getItem`. Without the guard an `async`
 * `getItem` hands the jar a Promise, which never parses as a session, so the user reads as signed
 * out with no error. The first `getItem` found returning a Promise switches the store, for the
 * rest of the page, to memory, with one console warning saying why. A Promise from `setItem` or
 * `removeItem` is not awaited and keeps the store; its rejection is caught and warned about once.
 */
export class SynchronousStore implements StorageLike {
  private fallback: MemoryStorage | null = null

  constructor(private readonly store: StorageLike) {}

  private warnedWriteFailure = false

  /** Whether `getItem` returned a Promise, so the session is now kept in memory. */
  get inMemory(): boolean {
    return this.fallback !== null
  }

  getItem(key: string): string | null {
    if (this.fallback) return this.fallback.getItem(key)
    const value: unknown = this.store.getItem(key)
    if (isThenable(value)) return this.fallBack('getItem', value).getItem(key)
    return value as string | null
  }

  setItem(key: string, value: string): void {
    if (this.fallback) return this.fallback.setItem(key, value)
    this.settle('setItem', this.store.setItem(key, value))
  }

  removeItem(key: string): void {
    if (this.fallback) return this.fallback.removeItem(key)
    this.settle('removeItem', this.store.removeItem(key))
  }

  /** A write-behind write: not awaited, and a rejection warned about once, never unhandled. */
  private settle(method: 'setItem' | 'removeItem', result: unknown): void {
    if (!isThenable(result)) return
    Promise.resolve(result).catch((error: unknown) => {
      if (this.warnedWriteFailure) return
      this.warnedWriteFailure = true
      console.warn(
        `[auth-js] sessionStore.${method} rejected; the session may not survive a reload.`,
        error
      )
    })
  }

  private fallBack(method: 'getItem', pending: PromiseLike<unknown>): MemoryStorage {
    // The store's own failure is no longer the client's to report; keep it out of the
    // unhandled-rejection log.
    Promise.resolve(pending).catch(() => {})
    console.warn(
      `[auth-js] sessionStore.${method} returned a Promise; a custom sessionStore's getItem ` +
        'must be synchronous (like localStorage). Keeping the session in memory for this ' +
        'page. It will not survive a reload.'
    )
    this.fallback = new MemoryStorage()
    return this.fallback
  }
}

/**
 * Whether a resolved store keeps the session across a page load: not memory, whether chosen, a
 * fallback for an unavailable store, a custom store that switched to memory mid-page, or the
 * default store holding a jar neither localStorage nor the cookies kept.
 * Ask it at use time, since that switch can come after the store is resolved.
 */
export function survivesLoad(store: StorageLike): boolean {
  if (store instanceof MemoryStorage) return false
  if (store instanceof DefaultJarStore) return !store.inMemory
  return !(store instanceof SynchronousStore && store.inMemory)
}

/**
 * An app's store, guarded by {@link SynchronousStore}. `getItem` is tried once up front so a store
 * that is asynchronous throughout is caught here, and memory returned for it, before the client
 * relies on the session surviving a reload.
 */
function synchronousStore(store: StorageLike): StorageLike {
  const guarded = new SynchronousStore(store)
  try {
    guarded.getItem('__auth_js_storage_probe__')
  } catch {
    // A store that throws on read is the app's to report, on the client's first real read.
  }
  return guarded.inMemory ? new MemoryStorage() : guarded
}

/**
 * Move a jar an earlier default left in `localStorage` into the cookie, so a user signed in
 * before the default became the cookie stays signed in. Only the default store (no
 * `sessionStore` set) does this, and a jar already in its cookie wins
 * ({@link DefaultJarStore.adoptOverflow}). A chosen store reads only itself: `'cookie'` never
 * reads `localStorage`, and `'localStorage'` never reads the cookie.
 */
export function adoptLocalStorageJar(store: StorageLike, key: string): void {
  if (store instanceof DefaultJarStore) store.adoptOverflow(key)
}

/** A stored cookie: its value and, when the backend gave one, when it expires (epoch ms). */
interface JarEntry {
  value: string
  expires?: number
}

/**
 * The backend's auth cookies, kept by the client. Values are kept exactly as issued (they are
 * signed by the backend); the client never reads or changes them.
 */
export class SessionJar {
  private clockAllowed = false

  /** `checksExpiry: false` sends the session cookie as stored, and any other entry too until
   * {@link allowClock}, so a jar read before a server request reads no clock. */
  constructor(
    private readonly storage: StorageLike,
    private readonly key: string,
    private readonly checksExpiry = true
  ) {}

  /** Call once a request is answered: later reads drop expired entries but keep the session. */
  allowClock(): void {
    this.clockAllowed = true
  }

  private read(): Record<string, JarEntry> {
    try {
      const raw = this.storage.getItem(this.key)
      const parsed = raw ? (JSON.parse(raw) as Record<string, JarEntry>) : {}
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }

  private write(entries: Record<string, JarEntry>): void {
    if (Object.keys(entries).length === 0) this.storage.removeItem(this.key)
    else this.storage.setItem(this.key, JSON.stringify(entries))
  }

  /** The `X-AmplifyGen3-Session` value: every unexpired cookie as `name=value; ...`. */
  header(now?: number): string {
    return Object.entries(this.read())
      .filter(([name, entry]) => this.live(name, entry, now))
      .map(([name, entry]) => `${name}=${entry.value}`)
      .join('; ')
  }

  /** Apply an `X-AmplifyGen3-Set-Session` value. Returns whether the session cookie changed. */
  apply(headerValue: string | null, now = Date.now()): boolean {
    if (!headerValue) return false
    let lines: unknown
    try {
      lines = JSON.parse(headerValue)
    } catch {
      return false
    }
    if (!Array.isArray(lines)) return false
    const entries = this.read()
    const before = sessionTokenOf(entries)
    for (const line of lines) {
      if (typeof line !== 'string') continue
      const parsed = parseSetCookie(line, now)
      if (!parsed) continue
      if (parsed.expires !== undefined && parsed.expires <= now) delete entries[parsed.name]
      else
        entries[parsed.name] = {
          value: parsed.value,
          ...(parsed.expires !== undefined && { expires: parsed.expires }),
        }
    }
    this.write(entries)
    return sessionTokenOf(entries) !== before
  }

  /**
   * Whether the jar holds a session cookie this client would send: one past its expiry is
   * ignored, as {@link header} ignores it (never, with `checksExpiry` false). The session may
   * still be expired or revoked server-side.
   */
  hasSession(now?: number): boolean {
    return this.sessionToken(now) !== null
  }

  /** The session cookie's value {@link hasSession} finds, or null. */
  sessionToken(now?: number): string | null {
    const entries = Object.entries(this.read()).filter(([name, entry]) =>
      this.live(name, entry, now)
    )
    return sessionTokenOf(Object.fromEntries(entries)) ?? null
  }

  /** When the session cookie {@link sessionToken} reads expires (epoch ms). Reads no clock. */
  sessionExpires(): number | undefined {
    const entries = this.read()
    const name = SESSION_COOKIE_NAMES.find((n) => n in entries)
    return name === undefined ? undefined : entries[name].expires
  }

  /** Forget every cookie. */
  clear(): void {
    this.storage.removeItem(this.key)
  }

  /** Whether `entry` counts as unexpired. Reads the clock only for an entry with an expiry, and
   * not at all for a session cookie or before {@link allowClock} when `checksExpiry` is false. */
  private live(name: string, entry: JarEntry, now: number | undefined): boolean {
    const exempt = !this.checksExpiry && (!this.clockAllowed || isSessionCookie(name))
    return exempt || entry.expires === undefined || entry.expires > (now ?? Date.now())
  }
}

function isSessionCookie(name: string): boolean {
  return (SESSION_COOKIE_NAMES as readonly string[]).includes(name)
}

/** The jar's session token: the first of {@link SESSION_COOKIE_NAMES} it holds, the cookie the
 * backend reads when more than one is present. */
function sessionTokenOf(entries: Record<string, JarEntry>): string | undefined {
  const name = SESSION_COOKIE_NAMES.find((n) => n in entries)
  return name === undefined ? undefined : entries[name].value
}

/** Parse one Set-Cookie line into its name, value and absolute expiry. */
export function parseSetCookie(
  line: string,
  now = Date.now()
): { name: string; value: string; expires?: number } | null {
  const [pair, ...attributes] = line.split(';')
  const eq = pair.indexOf('=')
  if (eq <= 0) return null
  const name = pair.slice(0, eq).trim()
  const value = pair.slice(eq + 1).trim()
  let expires: number | undefined
  for (const attribute of attributes) {
    const [rawKey, ...rest] = attribute.split('=')
    const key = rawKey.trim().toLowerCase()
    const attrValue = rest.join('=').trim()
    if (key === 'max-age') {
      const seconds = Number(attrValue)
      if (Number.isFinite(seconds)) expires = now + seconds * 1000
    } else if (key === 'expires' && expires === undefined) {
      const at = Date.parse(attrValue)
      if (Number.isFinite(at)) expires = at
    }
  }
  // An emptied value is how a cookie is cleared, whatever its expiry says.
  if (value === '') expires = now
  return { name, value, ...(expires !== undefined && { expires }) }
}

/**
 * `url` as the URL parser writes it (host lowercased, default port dropped, path encoded), so two
 * spellings of one URL compare equal. A string the parser rejects is kept as given.
 */
function parsedHref(url: string): string {
  try {
    return new URL(url).href
  } catch {
    return url
  }
}

/**
 * The mode a browser client runs in when `authMode` is not set. A backend on the page's own host
 * (on any port, such as a local backend on `localhost:3000` behind a dev server on
 * `localhost:5173`) is same-site, so the browser
 * keeps its session cookie: cookie mode. A backend on any other host gets token mode, because its
 * cookie is third-party to the page. A bare (non-browser) client is always in cookie mode.
 */
export function defaultAuthMode(authUrl: string, pageHref: string | undefined): 'token' | 'cookie' {
  if (pageHref === undefined) return 'cookie'
  try {
    const page = new URL(pageHref)
    const backend = new URL(authUrl, pageHref)
    return page.protocol === backend.protocol && page.hostname === backend.hostname ? 'cookie' : 'token'
  } catch {
    return 'token'
  }
}

/**
 * A `fetch` that runs every request to `authUrl` in token mode: it sends the jar instead of
 * browser cookies, and applies the cookies the backend returns. Other URLs pass through. Both
 * URLs are compared as parsed: the client requests the parsed form of its base URL, whatever
 * spelling the app gave it.
 */
export function tokenModeFetch(
  baseFetch: typeof fetch,
  jar: SessionJar,
  authUrl: string,
  onSessionChange?: () => void
): typeof fetch {
  const prefix = parsedHref(authUrl).replace(/\/$/, '')
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = parsedHref(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    )
    if (url !== prefix && !url.startsWith(`${prefix}/`)) return baseFetch(input, init)
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    )
    headers.set(SESSION_HEADER, jar.header())
    const response = await baseFetch(input, { ...init, headers, credentials: 'omit' })
    if (jar.apply(setSessionOf(response.headers))) onSessionChange?.()
    return response
  }
}

/**
 * Whether one call's own response carried a set-session header ({@link setSessionOf}). Pass `onResponse` as that
 * call's per-request fetch hook; `carried` stays undefined until a response arrives. A backend
 * serving token mode sends the header on every response that sets a cookie; one that predates
 * token mode never does.
 */
export interface SetSessionProbe {
  onResponse: (context: { response: Response }) => void
  carried?: boolean
}

export function setSessionProbe(): SetSessionProbe {
  const probe: SetSessionProbe = {
    onResponse: ({ response }) => {
      probe.carried = setSessionOf(response.headers) !== null
    },
  }
  return probe
}

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

/** A new PKCE code verifier (RFC 7636): 43 base64url characters from 32 random bytes. */
export function createVerifier(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}

/**
 * The S256 challenge of a verifier: base64url(SHA-256(verifier)). Synchronous, so a URL that
 * carries it (the hosted sign-in page's) can be built without awaiting WebCrypto.
 */
export function challengeOf(verifier: string): string {
  // A verifier is ASCII (RFC 7636 section 4.1), so its bytes are its char codes.
  return base64url(sha256(Uint8Array.from(verifier, (c) => c.charCodeAt(0))))
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** SHA-256 (FIPS 180-4) of a short message. */
export function sha256(message: Uint8Array): Uint8Array {
  const bitLength = message.length * 8
  const padded = new Uint8Array(((message.length + 9 + 63) >> 6) << 6)
  padded.set(message)
  padded[message.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000))
  view.setUint32(padded.length - 4, bitLength >>> 0)
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ])
  const w = new Uint32Array(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = w[i - 16] + s0 + w[i - 7] + s1
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const t1 = hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))
      hh = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h[0] += a
    h[1] += b
    h[2] += c
    h[3] += d
    h[4] += e
    h[5] += f
    h[6] += g
    h[7] += hh
  }
  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  h.forEach((word, i) => outView.setUint32(i * 4, word))
  return out
}

/**
 * The URL a token-mode redirect sign-in returns to: the root of `redirect`'s origin, marked, and
 * carrying `challenge` when given (a hosted sign-in page's, whose start cannot send it in a
 * header), since the backend hands a code or resume handle only to the root. The rest of
 * `redirect` (path, query and fragment) rides along in {@link RETURN_PARAM}, which the client goes
 * on to once it has spent the code; a backend that predates the root rule returns to the root with
 * it all the same. A URL with no root (a custom scheme), which the backend hands no code, is marked
 * in place ({@link markInPlace}).
 */
export function rootLandingURI(redirect: URL, challenge: string | null): string {
  if (redirect.protocol !== 'https:' && redirect.protocol !== 'http:') return markInPlace(redirect, challenge)
  const back = withoutFlowParams(redirect)
  const landing = new URL('/', back.origin)
  landing.searchParams.set(TOKEN_MODE_MARKER, 'token')
  if (challenge !== null) landing.searchParams.set(CHALLENGE_PARAM, challenge)
  const rest = `${back.pathname}${back.search}${back.hash}`
  if (rest !== '/') landing.searchParams.set(RETURN_PARAM, stringToBase64URL(rest))
  return landing.href
}

/** `redirect` itself, marked (and carrying `challenge` when given), without an earlier flow's parameters. */
function markInPlace(redirect: URL, challenge: string | null): string {
  const url = withoutFlowParams(redirect)
  url.searchParams.set(TOKEN_MODE_MARKER, 'token')
  if (challenge !== null) url.searchParams.set(CHALLENGE_PARAM, challenge)
  return url.href
}

/** A copy of `url` without an earlier flow's parameters, which must not be sent on to the next one. */
function withoutFlowParams(url: URL): URL {
  const copy = new URL(url.href)
  // Deleted only when present: a delete re-serializes the whole query.
  for (const name of [...LANDING_PARAMS, CODE_PARAM, RESUME_PARAM]) {
    if (copy.searchParams.has(name)) copy.searchParams.delete(name)
  }
  return copy
}

/**
 * `callbackURL` (or the current page when absent) as the token-mode landing the backend redirects
 * back to with a code or resume handle ({@link rootLandingURI}, with no challenge: the flow sends
 * its own in a header, or needs none). A relative URL resolves against the page. A callback on the
 * backend's own origin (`authUrl`'s) is marked in place: the backend hands no code to its own
 * pages, so the link ends on the page it names.
 */
export function markCallbackURL(callbackURL: string | undefined, pageHref: string, authUrl: string): string {
  const url = new URL(callbackURL ?? pageHref, pageHref)
  const backend = new URL(authUrl, pageHref)
  if (url.origin === backend.origin) return markInPlace(url, null)
  return rootLandingURI(url, null)
}

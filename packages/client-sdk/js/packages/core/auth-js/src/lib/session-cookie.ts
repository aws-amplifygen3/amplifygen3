/**
 * The token-mode jar in a first-party cookie on the app's own host (`sessionStore: 'cookie'`, the
 * default).
 *
 * A jar in `localStorage` is never seen by the app's server, so a server render reads no session.
 * Kept in a cookie on the app's host, the jar reaches the
 * app's server on every request, and `createServerAuth` (`/server`) forwards it to the backend in
 * `X-AmplifyGen3-Session`, the same header the browser sends. The cookie is written by script, so
 * it is not HTTP-only: page script can read it, exactly as it can read the `localStorage` jar.
 *
 * The cookie is `<prefix><storageKey>.session` (`:` in a storage key becomes `.`; any other
 * character a cookie name cannot hold becomes `_`). In a secure context the prefix is `__Host-`,
 * with `Secure; Path=/` and no `Domain`, so no other host can set a cookie by that name: apps
 * that share a parent domain are one site, and without the prefix a neighbour could plant its own
 * session on this app's server. On an `http:` page whose browser keeps no `Secure` cookie (local
 * development off `localhost`, or Safari) there is no prefix and no `Secure`.
 * Both are `SameSite=Lax`, so the jar rides top-level navigations to the app but not cross-site
 * subrequests.
 *
 * The value is the jar's JSON in base64url. Its alphabet is one that every cookie layer leaves
 * alone: a framework that percent-decodes on read and percent-encodes on write (Next.js
 * `request.cookies` / `response.cookies`, the `cookie` package) passes it through unchanged.
 *
 * A jar that does not fit one cookie is split into `<name>.0`, `<name>.1`, ..., each under
 * {@link CHUNK_LENGTH} characters, and read back by joining them in order.
 */

import { stringFromBase64URL } from './base64url'
import { stringToBase64URL } from './base64url'
import type { StorageLike } from './token-mode'

/** Where a cookie is written, and for how long. */
export interface SessionCookieOptions {
  path: '/'
  sameSite: 'lax'
  secure: boolean
  httpOnly: false
  /** Seconds; 0 removes the cookie. */
  maxAge: number
}

/** One cookie the jar asks to be set (or removed, with an empty value and `maxAge: 0`). */
export interface SessionCookie {
  name: string
  value: string
  options: SessionCookieOptions
}

/**
 * How long the cookie lives: 400 days, the longest a browser keeps one. The jar's own entries keep
 * their real expiries, and an expired one is never sent, so the cookie outliving them costs
 * nothing.
 */
export const SESSION_COOKIE_MAX_AGE = 400 * 24 * 60 * 60

/** The longest value one cookie of the jar holds; browsers keep about 4096 bytes per cookie. */
export const CHUNK_LENGTH = 3000

/** The most chunks a jar is written to or read from, past the backend's own 8 KiB jar cap. */
export const MAX_CHUNKS = 10

/** The prefix that locks a cookie to the host that set it. */
export const HOST_PREFIX = '__Host-'

/**
 * The jar cookie's name for a storage key (the key `SessionJar` stores under,
 * `<storageKey>:session`).
 */
export function sessionCookieName(key: string, secure: boolean): string {
  const name = key.replace(/:/g, '.').replace(/[^A-Za-z0-9!#$%&'*+\-.^_`|~]/g, '_')
  return secure ? `${HOST_PREFIX}${name}` : name
}

/** Reads one cookie by name, and writes cookies. */
export interface CookieIO {
  /** The cookie's value; undefined when absent (or, where the source can tell, sent twice). */
  get(name: string): string | undefined
  set(cookies: SessionCookie[]): void
}

/**
 * A {@link StorageLike} over cookies. Each storage key is one cookie (chunked when long), so the
 * jar's `getItem`/`setItem`/`removeItem` read and write it. Values are base64url, since the jar
 * is JSON and a cookie value cannot hold `"`, `,`, `;` or spaces.
 */
export class CookieStorage implements StorageLike {
  constructor(
    private readonly io: CookieIO,
    private readonly secure: boolean
  ) {}

  /** The names of the cookies `key` is stored in now, in order. */
  private present(name: string): string[] {
    if (this.io.get(name) !== undefined) return [name]
    const chunks: string[] = []
    for (let i = 0; i < MAX_CHUNKS && this.io.get(`${name}.${i}`) !== undefined; i++)
      chunks.push(`${name}.${i}`)
    return chunks
  }

  getItem(key: string): string | null {
    const name = sessionCookieName(key, this.secure)
    const encoded = this.present(name)
      .map((n) => this.io.get(n) ?? '')
      .join('')
    return encoded === '' ? null : fromBase64Url(encoded)
  }

  setItem(key: string, value: string): void {
    const name = sessionCookieName(key, this.secure)
    const encoded = stringToBase64URL(value)
    const pieces: string[] = []
    for (let at = 0; at < encoded.length; at += CHUNK_LENGTH)
      pieces.push(encoded.slice(at, at + CHUNK_LENGTH))
    // A jar past what getItem reads back would come back truncated, so refuse it here instead.
    if (pieces.length > MAX_CHUNKS)
      throw new Error(
        `The session is too large for the cookie store (${encoded.length} characters, at most ${MAX_CHUNKS * CHUNK_LENGTH})`
      )
    const written =
      pieces.length === 1
        ? [{ name, value: pieces[0] }]
        : pieces.map((piece, i) => ({ name: `${name}.${i}`, value: piece }))
    const keep = new Set(written.map((c) => c.name))
    const stale = this.present(name).filter((n) => !keep.has(n))
    this.io.set([
      ...written.map((c) => this.cookie(c.name, c.value, SESSION_COOKIE_MAX_AGE)),
      ...stale.map((n) => this.cookie(n, '', 0)),
    ])
  }

  removeItem(key: string): void {
    const stale = this.present(sessionCookieName(key, this.secure))
    if (stale.length > 0) this.io.set(stale.map((n) => this.cookie(n, '', 0)))
  }

  private cookie(name: string, value: string, maxAge: number): SessionCookie {
    return {
      name,
      value,
      options: { path: '/', sameSite: 'lax', secure: this.secure, httpOnly: false, maxAge },
    }
  }
}

/**
 * One cookie as `Set-Cookie` text: what `document.cookie` takes, and what a server without a
 * cookie API sends for each cookie `setCookies` receives.
 */
export function serializeCookie(cookie: SessionCookie): string {
  const { name, value, options } = cookie
  return [
    `${name}=${value}`,
    `Path=${options.path}`,
    `Max-Age=${options.maxAge}`,
    'SameSite=Lax',
    ...(options.secure ? ['Secure'] : []),
  ].join('; ')
}

/**
 * Parses a `Cookie` header (or `document.cookie`) into name -> value. A name it carries more than
 * once maps to undefined: the copies may come from different hosts or paths, and the jar is not
 * read from a cookie it cannot tell apart.
 */
export function parseCookieHeader(
  header: string | null | undefined
): Map<string, string | undefined> {
  const cookies = new Map<string, string | undefined>()
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    cookies.set(name, cookies.has(name) ? undefined : value)
  }
  return cookies
}

/** The text a base64url value holds, or null when it is not base64url of UTF-8. */
export function fromBase64Url(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
  try {
    return stringFromBase64URL(value)
  } catch {
    return null
  }
}

/** The last `document.cookie` parsed, so the reads of one jar access parse it once. */
let parsedDocumentCookies: { text: string; cookies: Map<string, string | undefined> } | undefined

/** The page's cookies, read fresh on every call, so a jar the app's server rewrote is seen. */
const documentCookies: CookieIO = {
  get: (name) => {
    const text = document.cookie
    if (parsedDocumentCookies?.text !== text)
      parsedDocumentCookies = { text, cookies: parseCookieHeader(text) }
    return parsedDocumentCookies.cookies.get(name)
  },
  set: (cookies) => {
    for (const cookie of cookies) document.cookie = serializeCookie(cookie)
  },
}

/**
 * The browser's cookie store for the jar, or null where the page has no cookies or refuses a
 * write (no `document`, cookies blocked, a sandboxed iframe). A secure context gets the
 * host-locked cookie: every `https:` page, and `http://localhost` where the browser keeps a
 * `Secure` cookie from it (Chrome, Firefox). Elsewhere on `http:` it is the unprefixed one.
 */
export function browserCookieStorage(): CookieStorage | null {
  if (typeof document === 'undefined' || typeof location === 'undefined') return null
  const https = location.protocol === 'https:'
  const secure = https || globalThis.isSecureContext === true
  const choices = https ? [true] : secure ? [true, false] : [false]
  for (const choice of choices) {
    const store = new CookieStorage(documentCookies, choice)
    if (accepts(store)) return store
  }
  return null
}

/** Whether a cookie written through `store` reads back. */
function accepts(store: CookieStorage): boolean {
  const probe = '__auth_js_cookie_probe__'
  try {
    store.setItem(probe, '1')
    const stored = store.getItem(probe) === '1'
    store.removeItem(probe)
    return stored
  } catch {
    return false
  }
}

import { base64UrlToUint8Array } from './base64url'
import { stringFromBase64URL } from './base64url'
import { BASE64URL_REGEX } from './constants'
import { AuthInvalidJwtError } from './errors'
import { JwtHeader } from './types'
import { JwtPayload } from './types'
import { Uint8Array_ } from './types'

/**
 * True when `hostname` is a loopback host the SDK treats as a LOCAL backend (an
 * `aws amplifygen3 local run` stack):
 * `localhost` / any `*.localhost` (RFC 6761), the IPv4 loopback block `127.0.0.0/8`, the IPv6
 * loopback `::1`, or the unspecified `0.0.0.0` (a common local-bind host). Purely SYNCHRONOUS and
 * isomorphic (no DNS), so it recognizes only literal loopback hosts -- not an alias that merely
 * RESOLVES to loopback. This is the shared local-detection primitive: `@aws-amplifygen3/backend-client-js`'s
 * `createClient` and `createServerAdmin` both key "is this a local backend?" off the URL through
 * it, rather than off the key value.
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '') // strip IPv6 brackets if present
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '0.0.0.0') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) // 127.0.0.0/8
}

/** The `local` option of every entry point that takes a backend URL. */
export interface LocalModeOption {
  /**
   * Force local mode on or off. Defaults to `true` when the backend URL has a loopback host
   * ({@link isLoopbackHost}), else `false`. Set it to `true` for a host that reaches a local
   * development stack but is not loopback (an alias, or `host.docker.internal`).
   */
  local?: boolean
}

/**
 * Whether an entry point addressing `url` runs in LOCAL mode: `local` when it is given, else a
 * loopback host. The one local-mode rule: `createClient`, `createServerAdmin` and the database
 * connector all decide through it, so they cannot disagree about the same backend URL.
 */
export function isLocalMode(url: URL | undefined, local?: boolean): boolean {
  return local ?? (url !== undefined && isLoopbackHost(url.hostname))
}

/**
 * Throws unless `url` is safe to send backend credentials to: `https:`, or plaintext `http:` to a
 * loopback host (or to any host when `allowPlaintext` is set, e.g. `createClient`'s `local: true`
 * escape hatch for an aliased local backend). A request carries the `apikey` and often a session
 * bearer, so plaintext to a remote host hands both to anything on-path.
 *
 * @param label - the option name to cite in the error (e.g. `'backendUrl'`).
 * @param hint - an entry-point-specific remedy appended to the error.
 */
export function assertSecureTransport(
  url: URL,
  label: string,
  allowPlaintext = false,
  hint = ''
): void {
  if (url.protocol !== 'http:' || allowPlaintext || isLoopbackHost(url.hostname)) return
  throw new Error(
    `Invalid ${label}: plaintext http:// to non-loopback host ${url.hostname} would expose ` +
      `credentials; use https://.${hint ? ` ${hint}` : ''}`
  )
}

/**
 * `value` without its trailing slashes. A loop, not `/\/+$/`: that regex backtracks quadratically
 * on a long run of slashes that does not end the string.
 */
export function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--
  return value.slice(0, end)
}

/**
 * `url`'s path with repeated slashes collapsed and a trailing slash dropped, so
 * `https://<backend>//auth/` gives `/auth` and the root gives `''`. The backend routes a path as
 * sent and does not collapse it, so a caller that normalizes with this must also send under it.
 */
export function backendPath(url: URL): string {
  return url.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '')
}

/**
 * Why a SigV4-signed request under the base URL `url` can never succeed, or `null` when it can.
 * It does not throw: the caller reports the reason through its own error channel at call time,
 * so a client built at module load from such a URL fails its signed calls, not the app's build.
 *
 * A SigV4 signature covers the host and the path the request is sent to, and the backend
 * verifies it against the request as it arrives. The backend serves only at its root, so a
 * signed base URL must be the backend's own endpoint with `rootPath` as its whole path. Through a
 * proxy that strips a path prefix and sends the backend's host, the signature no longer matches
 * and every call is refused 401; sent directly, the backend has no route under the prefix. A
 * proxy that rewrites only the Host, at the root, is not detected.
 *
 * `url` is the base the caller sends under, compared as is apart from one trailing slash: a
 * repeated slash is a different path to the backend. For a deployed backend only: a local backend
 * checks only that a request is signed, so callers skip this in local mode.
 *
 * @param url - the parsed base URL the requests are sent under.
 * @param opts.rootPath - the path the base must have: `''` for a data client's `backendUrl`,
 *   `'/auth'` for `createServerAdmin`'s `baseUrl`.
 * @param opts.label - the option name to cite in the reason.
 */
export function signedBaseUrlRefusal(
  url: URL,
  opts: { rootPath: '' | '/auth'; label: string }
): string | null {
  if (url.pathname.replace(/\/$/, '') === opts.rootPath) return null
  const own = `the backend's own endpoint URL${opts.rootPath ? ` plus ${opts.rootPath}` : ''}`
  // origin + pathname, not href: never repeat userinfo or a query from the caller's URL.
  return (
    `Invalid ${opts.label} for a SigV4-signed request: ${url.origin}${url.pathname} has the ` +
    `path ${url.pathname}; use ${own}. A SigV4 signature covers the host and path it is ` +
    `sent to: through a proxy that rewrites them every signed call is refused with a 401, and ` +
    `sent directly, the backend serves no such path. The request was not sent.`
  )
}

type Fetch = typeof fetch

export const resolveFetch = (customFetch?: Fetch): Fetch => {
  if (customFetch) {
    return (...args) => customFetch(...args)
  }
  return (...args) => fetch(...args)
}

export function decodeJWT(token: string): {
  header: JwtHeader
  payload: JwtPayload
  signature: Uint8Array_
  raw: {
    header: string
    payload: string
  }
} {
  const parts = token.split('.')

  if (parts.length !== 3) {
    throw new AuthInvalidJwtError('Invalid JWT structure')
  }

  // Regex checks for base64url format
  for (let i = 0; i < parts.length; i++) {
    if (!BASE64URL_REGEX.test(parts[i] as string)) {
      throw new AuthInvalidJwtError('JWT not in base64url format')
    }
  }
  const data = {
    // using base64url lib
    header: JSON.parse(stringFromBase64URL(parts[0])),
    payload: JSON.parse(stringFromBase64URL(parts[1])),
    signature: base64UrlToUint8Array(parts[2]),
    raw: {
      header: parts[0],
      payload: parts[1],
    },
  }
  return data
}

/**
 * The storage key `@aws-amplifygen3/backend-client-js`'s `createClient` gives a backend's auth
 * client when the app sets none: namespaced by the backend host's first label, so two backends (or
 * two branches) in one browser origin keep apart. `createServerAuth` reads the session cookie
 * under it too, so the two agree without the app naming the key.
 */
export function defaultStorageKey(backendHostname: string): string {
  return `backend-${backendHostname.split('.')[0]}-auth-token`
}

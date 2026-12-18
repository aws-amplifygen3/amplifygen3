/**
 * The browser stores a token-mode jar can sit in, for jsdom suites: the default cookie store
 * (`lib/session-cookie.ts`), and `localStorage`, where an earlier default kept it.
 */
import { stringFromBase64URL } from '../../src/lib/base64url'
import { sessionCookieName } from '../../src/lib/session-cookie'

/** Empties the jar cookies, `localStorage` and `sessionStorage`. jsdom keeps cookies across a file's tests. */
export function clearSessionStores(): void {
  localStorage.clear()
  sessionStorage.clear()
  for (const part of document.cookie.split(';')) {
    const name = part.slice(0, part.indexOf('=')).trim()
    if (!name) continue
    document.cookie = `${name}=; Path=/; Max-Age=0${name.startsWith('__Host-') ? '; Secure' : ''}`
  }
}

/** The jar stored under `key` (`<storageKey>:session`) in the default cookie store, parsed; null when none. */
export function cookieJar(key: string): Record<string, { value: string; expires?: number }> | null {
  const cookies = new Map(
    document.cookie
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)] as const)
  )
  for (const secure of [true, false]) {
    const name = sessionCookieName(key, secure)
    let encoded = cookies.get(name)
    if (encoded === undefined) {
      const chunks: string[] = []
      for (let i = 0; cookies.has(`${name}.${i}`); i++) chunks.push(cookies.get(`${name}.${i}`)!)
      encoded = chunks.length > 0 ? chunks.join('') : undefined
    }
    if (encoded) return JSON.parse(stringFromBase64URL(encoded))
  }
  return null
}

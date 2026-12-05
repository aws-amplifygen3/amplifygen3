import { createHash } from 'node:crypto'
import { randomBytes } from 'node:crypto'

import { afterEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import { challengeOf } from '../../src/lib/token-mode'
import { CODE_PARAM } from '../../src/lib/token-mode'
import { codeOf } from '../../src/lib/token-mode'
import { createVerifier } from '../../src/lib/token-mode'
import { deleteCodes } from '../../src/lib/token-mode'
import { markCallbackURL } from '../../src/lib/token-mode'
import { MemoryStorage } from '../../src/lib/token-mode'
import { parseSetCookie } from '../../src/lib/token-mode'
import { resolveStorage } from '../../src/lib/token-mode'
import { SESSION_HEADER } from '../../src/lib/token-mode'
import { SessionJar } from '../../src/lib/token-mode'
import { SET_SESSION_HEADER } from '../../src/lib/token-mode'
import { setSessionProbe } from '../../src/lib/token-mode'
import { sha256 } from '../../src/lib/token-mode'
import { type StorageLike } from '../../src/lib/token-mode'
import { survivesLoad } from '../../src/lib/token-mode'
import { SynchronousStore } from '../../src/lib/token-mode'
import { tokenModeFetch } from '../../src/lib/token-mode'

const NOW = Date.UTC(2026, 9, 27)
const AUTH = 'https://backend.example.com/auth'

describe('parseSetCookie', () => {
  test('reads the name, value and a Max-Age expiry', () => {
    expect(parseSetCookie('amplifygen3.session_token=abc.sig; Max-Age=60; Path=/; HttpOnly', NOW)).toEqual({
      name: 'amplifygen3.session_token',
      value: 'abc.sig',
      expires: NOW + 60_000,
    })
  })

  test('reads Expires, and Max-Age wins over it', () => {
    const expires = 'Wed, 28 Oct 2026 00:00:00 GMT'
    expect(parseSetCookie(`a=1; Expires=${expires}`, NOW)?.expires).toBe(Date.parse(expires))
    expect(parseSetCookie(`a=1; Max-Age=5; Expires=${expires}`, NOW)?.expires).toBe(NOW + 5000)
    expect(parseSetCookie(`a=1; Expires=${expires}; Max-Age=5`, NOW)?.expires).toBe(NOW + 5000)
  })

  test('keeps an `=` inside the value, and has no expiry for a session cookie', () => {
    expect(parseSetCookie('a=x=y; Path=/', NOW)).toEqual({ name: 'a', value: 'x=y' })
  })

  test('an emptied value is a deletion, and a line without a name is ignored', () => {
    expect(parseSetCookie('a=; Path=/', NOW)).toEqual({ name: 'a', value: '', expires: NOW })
    expect(parseSetCookie('=v', NOW)).toBeNull()
    expect(parseSetCookie('novalue', NOW)).toBeNull()
  })

  test('an unparseable expiry is ignored', () => {
    expect(parseSetCookie('a=1; Max-Age=soon; Expires=never', NOW)).toEqual({ name: 'a', value: '1' })
  })
})

describe('SessionJar', () => {
  const setSession = (...lines: string[]) => JSON.stringify(lines)

  test('applies the backend cookies, sends them back, and reports a session change', () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    expect(jar.hasSession(NOW)).toBe(false)
    expect(jar.apply(setSession('amplifygen3.session_token=t1; Max-Age=60', 'other=o'), NOW)).toBe(true)
    expect(jar.header(NOW)).toBe('amplifygen3.session_token=t1; other=o')
    expect(jar.hasSession(NOW)).toBe(true)
    expect(jar.apply(setSession('other=o2'), NOW)).toBe(false)
    // The HTTPS cookie is the one the backend reads once both are present, so it is a change.
    expect(jar.apply(setSession('__Secure-amplifygen3.session_token=t2'), NOW)).toBe(true)
  })

  test('counts a session cookie under the amplifygen3 prefix', () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    expect(jar.apply(setSession('__Secure-amplifygen3.session_token=t1; Max-Age=60'), NOW)).toBe(true)
    expect(jar.hasSession(NOW)).toBe(true)
  })

  test('with a host-locked and a __Secure- copy in the jar, follows the __Host- one', () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    jar.apply(setSession('__Secure-amplifygen3.session_token=old', '__Host-amplifygen3.session_token=a'), NOW)
    // The __Host- cookie changing is a session change even though the __Secure- one does not.
    expect(jar.apply(setSession('__Host-amplifygen3.session_token=b'), NOW)).toBe(true)
    // The __Secure- cookie changing alone is not: the backend reads the __Host- one.
    expect(jar.apply(setSession('__Secure-amplifygen3.session_token=old2'), NOW)).toBe(false)
    // Deleting the __Host- cookie falls back to the __Secure- one.
    expect(jar.apply(setSession('__Host-amplifygen3.session_token=; Max-Age=0'), NOW)).toBe(true)
    expect(jar.hasSession(NOW)).toBe(true)
  })

  test('does not count an unrelated *.session_token cookie as the session', () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    expect(jar.apply(setSession('other.session_token=x'), NOW)).toBe(false)
    expect(jar.hasSession(NOW)).toBe(false)
  })

  test('drops a cookie deleted by Max-Age=0 or an empty value, and omits expired ones', () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    jar.apply(setSession('amplifygen3.session_token=t; Max-Age=60', 'a=1', 'b=2; Max-Age=1'), NOW)
    expect(jar.header(NOW + 2000)).toBe('amplifygen3.session_token=t; a=1')
    expect(jar.apply(setSession('amplifygen3.session_token=; Max-Age=0', 'a=; Path=/'), NOW)).toBe(true)
    expect(jar.hasSession(NOW)).toBe(false)
    expect(jar.header(NOW)).toBe('b=2')
  })

  test('removes its key when it empties, and clear() forgets everything', () => {
    const storage = new MemoryStorage()
    const jar = new SessionJar(storage, 'k')
    jar.apply(setSession('a=1'), NOW)
    expect(storage.getItem('k')).not.toBeNull()
    jar.apply(setSession('a=; Max-Age=0'), NOW)
    expect(storage.getItem('k')).toBeNull()
    jar.apply(setSession('a=1'), NOW)
    jar.clear()
    expect(storage.getItem('k')).toBeNull()
    expect(jar.header()).toBe('')
  })

  test('ignores a missing, malformed or non-array header and non-string lines', () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    expect(jar.apply(null)).toBe(false)
    expect(jar.apply('not json')).toBe(false)
    expect(jar.apply('{"a":1}')).toBe(false)
    expect(jar.apply(JSON.stringify([1, 'novalue', 'a=1']), NOW)).toBe(false)
    expect(jar.header(NOW)).toBe('a=1')
  })

  test('treats corrupt stored state as an empty jar', () => {
    const storage = new MemoryStorage()
    storage.setItem('k', '{broken')
    expect(new SessionJar(storage, 'k').header()).toBe('')
    storage.setItem('k', 'null')
    expect(new SessionJar(storage, 'k').header()).toBe('')
  })
})

describe('resolveStorage', () => {
  const g = globalThis as Record<string, unknown>
  afterEach(() => {
    delete g.localStorage
    vi.restoreAllMocks()
  })

  test('uses a custom synchronous store, and memory on request', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const custom = new MemoryStorage()
    const store = resolveStorage(custom)
    expect(store).toBeInstanceOf(SynchronousStore)
    store.setItem('k', 'v')
    expect(custom.getItem('k')).toBe('v')
    expect(store.getItem('k')).toBe('v')
    store.removeItem('k')
    expect(custom.getItem('k')).toBeNull()
    expect(resolveStorage('memory')).toBeInstanceOf(MemoryStorage)
    expect(warn).not.toHaveBeenCalled()
  })

  test('falls back to memory, warning once, for a custom store whose methods are async', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const items = new Map<string, string>()
    const asyncStore = {
      getItem: async (key: string) => items.get(key) ?? null,
      setItem: async (key: string, value: string) => void items.set(key, value),
      removeItem: async (key: string) => void items.delete(key),
    } as unknown as StorageLike
    const store = resolveStorage(asyncStore)
    expect(store).toBeInstanceOf(MemoryStorage)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/sessionStore\.getItem returned a Promise/)
    expect(String(warn.mock.calls[0][0])).toMatch(/must be synchronous/)
    // The session is kept, so the user is not silently signed out.
    const jar = new SessionJar(store, 'k')
    expect(jar.apply(JSON.stringify(['amplifygen3.session_token=t1.sig; Path=/']))).toBe(true)
    expect(jar.sessionToken()).toBe('t1.sig')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  test('keeps a custom store whose setItem and removeItem are async, catching a rejection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const items = new Map<string, string>()
    const writeBehind = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value)
        return Promise.reject(new Error('quota'))
      },
      removeItem: async (key: string) => void items.delete(key),
    } as unknown as StorageLike
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const store = resolveStorage(writeBehind)
      expect(store).toBeInstanceOf(SynchronousStore)
      const jar = new SessionJar(store, 'k')
      jar.apply(JSON.stringify(['amplifygen3.session_token=t1.sig; Path=/']))
      jar.apply(JSON.stringify(['amplifygen3.session_token=t2.sig; Path=/']))
      expect((store as SynchronousStore).inMemory).toBe(false)
      expect(survivesLoad(store)).toBe(true)
      // The write reached the app's store, and the jar reads it back from there.
      expect(items.get('k')).toContain('t2.sig')
      expect(jar.sessionToken()).toBe('t2.sig')
      jar.clear()
      expect(items.has('k')).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toMatch(/sessionStore\.setItem rejected/)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  test('switches to memory mid-page when getItem turns async, and then no longer survives a load', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let reads = 0
    const lateAsync = {
      getItem: () => (reads++ === 0 ? null : Promise.resolve(null)),
      setItem: () => {},
      removeItem: () => {},
    } as unknown as StorageLike
    const store = resolveStorage(lateAsync)
    expect(store).toBeInstanceOf(SynchronousStore)
    expect(survivesLoad(store)).toBe(true)
    const jar = new SessionJar(store, 'k')
    jar.apply(JSON.stringify(['amplifygen3.session_token=t1.sig; Path=/']))
    expect((store as SynchronousStore).inMemory).toBe(true)
    expect(survivesLoad(store)).toBe(false)
    expect(jar.sessionToken()).toBe('t1.sig')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(survivesLoad(new MemoryStorage())).toBe(false)
  })

  test('returns a working Web Storage', () => {
    const store = new MemoryStorage()
    g.localStorage = store
    expect(resolveStorage()).toBe(store)
  })

  test('falls back to memory, with a warning, when the storage is missing or refuses writes', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(resolveStorage('sessionStorage')).toBeInstanceOf(MemoryStorage)
    g.localStorage = {
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    }
    expect(resolveStorage('localStorage')).toBeInstanceOf(MemoryStorage)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0][0])).toMatch(/sessionStorage is unavailable/)
  })
})

describe('tokenModeFetch', () => {
  const ok = (headers: Record<string, string> = {}) => new Response('{}', { headers })

  test('sends the jar with no browser cookies, and applies the cookies that come back', async () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    jar.apply(JSON.stringify(['a=1']))
    const base = vi.fn(async () => ok({ [SET_SESSION_HEADER]: JSON.stringify(['amplifygen3.session_token=t']) }))
    const changed = vi.fn()
    const f = tokenModeFetch(base as unknown as typeof fetch, jar, `${AUTH}/`, changed)

    await f(`${AUTH}/get-session`, { headers: { apikey: 'k1' } })
    const [, init] = base.mock.calls[0] as unknown as [string, RequestInit]
    const headers = new Headers(init.headers)
    expect(headers.get(SESSION_HEADER)).toBe('a=1')
    expect(headers.get('apikey')).toBe('k1')
    expect(init.credentials).toBe('omit')
    expect(jar.header()).toBe('a=1; amplifygen3.session_token=t')
    expect(changed).toHaveBeenCalledTimes(1)
  })

  test('takes headers from a Request or URL input', async () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    const base = vi.fn(async () => ok())
    const f = tokenModeFetch(base as unknown as typeof fetch, jar, AUTH)
    await f(new Request(`${AUTH}/token`, { headers: { apikey: 'k2' } }))
    await f(new URL(AUTH))
    const first = new Headers((base.mock.calls[0] as unknown as [unknown, RequestInit])[1].headers)
    expect(first.get('apikey')).toBe('k2')
    expect(first.get(SESSION_HEADER)).toBe('')
    expect(base).toHaveBeenCalledTimes(2)
  })

  test('matches the auth URL however it is spelled, as the URL parser writes it', async () => {
    // A client sends the URL the parser builds from its base (host lowercased, default port
    // dropped), not the spelling the app passed.
    const jar = new SessionJar(new MemoryStorage(), 'k')
    const base = vi.fn(async () => ok())
    const f = tokenModeFetch(base as unknown as typeof fetch, jar, 'https://Backend.Example.com:443/auth/')
    await f(new URL('sign-in/email', 'https://Backend.Example.com:443/auth/'))
    await f('https://BACKEND.example.com/auth/get-session')
    const inits = (base.mock.calls as unknown as [unknown, RequestInit?][]).map(([, init]) => init)
    expect(inits.map((init) => init?.credentials)).toEqual(['omit', 'omit'])
    expect(inits.map((init) => new Headers(init?.headers).has(SESSION_HEADER))).toEqual([true, true])
  })

  test('passes other URLs through untouched, including a look-alike prefix', async () => {
    const jar = new SessionJar(new MemoryStorage(), 'k')
    const base = vi.fn(async () => ok())
    const f = tokenModeFetch(base as unknown as typeof fetch, jar, AUTH)
    const init = { headers: { a: 'b' } }
    await f('https://backend.example.com/rest/widgets', init)
    await f('https://backend.example.com/authority', init)
    expect(base.mock.calls).toEqual([
      ['https://backend.example.com/rest/widgets', init],
      ['https://backend.example.com/authority', init],
    ])
  })
})

describe('setSessionProbe', () => {
  test('records whether the response it is handed carried the header', () => {
    const probe = setSessionProbe()
    expect(probe.carried).toBeUndefined()
    probe.onResponse({ response: new Response('{}', { headers: { [SET_SESSION_HEADER]: '[]' } }) })
    expect(probe.carried).toBe(true)
    probe.onResponse({ response: new Response('{}') })
    expect(probe.carried).toBe(false)
  })
})

describe('PKCE', () => {
  test('sha256 matches Node for empty, one-block and multi-block messages', () => {
    for (const length of [0, 3, 55, 56, 63, 64, 65, 200]) {
      const message = randomBytes(length)
      expect(Buffer.from(sha256(message)).toString('hex')).toBe(
        createHash('sha256').update(message).digest('hex')
      )
    }
  })

  test('a verifier is 43 base64url characters, and its challenge is S256', () => {
    const verifier = createVerifier()
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(createVerifier()).not.toBe(verifier)
    expect(challengeOf(verifier)).toBe(createHash('sha256').update(verifier).digest('base64url'))
  })

  test('the RFC 7636 appendix B example', () => {
    expect(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    )
  })
})

describe('markCallbackURL', () => {
  const page = 'https://app.example.com/account?tab=1'
  const auth = 'https://backend.example.com/auth'
  /** `text` as base64url, the form the path to go on to travels in. */
  const b64 = (text: string) => Buffer.from(text).toString('base64url')

  test("marks the callback's origin root, carrying the callback's path, resolving a relative one against the page", () => {
    expect(markCallbackURL('https://app.example.com/done', page, auth)).toBe(
      `https://app.example.com/?amplifygen3_mode=token&amplifygen3_return=${b64('/done')}`
    )
    expect(markCallbackURL('/done?x=1', page, auth)).toBe(
      `https://app.example.com/?amplifygen3_mode=token&amplifygen3_return=${b64('/done?x=1')}`
    )
    expect(markCallbackURL('https://app.example.com/', page, auth)).toBe('https://app.example.com/?amplifygen3_mode=token')
  })

  test('defaults to the current page and drops a stale code', () => {
    expect(markCallbackURL(undefined, `${page}&${CODE_PARAM}=old`, auth)).toBe(
      `https://app.example.com/?amplifygen3_mode=token&amplifygen3_return=${b64('/account?tab=1')}`
    )
  })

  test("marks in place a URL with no root (a custom scheme), and a page of the backend's own origin, which no code goes to", () => {
    expect(markCallbackURL('myapp://done?x=1', page, auth)).toBe('myapp://done?x=1&amplifygen3_mode=token')
    expect(markCallbackURL('https://backend.example.com/auth/callback/verified?x=1', page, auth)).toBe(
      'https://backend.example.com/auth/callback/verified?x=1&amplifygen3_mode=token'
    )
  })

  test("a backend on the page's own origin, under any path, is the backend's own origin: callbacks there are marked in place", () => {
    for (const authUrl of ['https://app.example.com/backend/auth', '/backend/auth']) {
      expect(markCallbackURL('/dashboard', page, authUrl), authUrl).toBe(
        'https://app.example.com/dashboard?amplifygen3_mode=token'
      )
    }
  })
})

describe('the code on a redirect back', () => {
  test('is read and removed under the amplifygen3 name only', () => {
    expect(codeOf(new URL('https://app.example.com/?amplifygen3_code=a'))).toBe('a')
    expect(codeOf(new URL('https://app.example.com/?x=1'))).toBeNull()
    const url = new URL('https://app.example.com/?x=1&amplifygen3_code=a')
    deleteCodes(url)
    expect(url.search).toBe('?x=1')
  })
})

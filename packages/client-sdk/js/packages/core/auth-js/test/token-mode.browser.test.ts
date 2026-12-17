/**
 * @vitest-environment jsdom
 *
 * Token mode in a browser (lib/token-mode.ts): the client keeps the backend's session cookies
 * and sends them in a header instead of relying on the browser's third-party cookies, and
 * redirect sign-ins come back with a single-use code it exchanges on page load.
 */
import { beforeEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import BackendAuthClient from '../src/BackendAuthClient'
import { PENDING_SIGN_IN_WAIT_MS } from '../src/BackendAuthClient'
import { createAuthClient } from '../src/client/createAuthClient'
import { isAuthSessionMissingError } from '../src/lib/errors'
import { navigate } from '../src/lib/navigate'
import { challengeOf } from '../src/lib/token-mode'
import { defaultAuthMode } from '../src/lib/token-mode'
import { AUTH_URL } from './helpers/mock-auth-server'
import { FUTURE_EXP } from './helpers/mock-auth-server'
import { jsonResponse } from './helpers/mock-auth-server'
import { makeJwt } from './helpers/mock-auth-server'
import { withSetSession } from './helpers/mock-auth-server'
import { clearSessionStores } from './helpers/session-stores'
import { cookieJar } from './helpers/session-stores'

// jsdom follows no navigation and its `location.assign` cannot be spied on.
vi.mock('../src/lib/navigate', () => ({ navigate: vi.fn() }))

const KEY = 'backend-test-auth-token'
const JAR_KEY = `${KEY}:session`
const VERIFIER_KEY = `${KEY}:pkce-verifier`
const FLOW_KEY = `${KEY}:oauth-flow`

type Call = { path: string; headers: Headers; credentials?: RequestCredentials; body: any }

/**
 * A fake auth server answering by path suffix. A route is handed the request body and headers
 * and returns a body, or a Response; a body comes back with `setSession` (the cookies the backend
 * set) as X-AmplifyGen3-Set-Session.
 */
function server(routes: Record<string, (body: any, headers: Headers) => unknown | Response>, base = AUTH_URL) {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (url: unknown, init: RequestInit = {}) => {
    const path = String(url).split('?')[0].slice(base.length)
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const headers = new Headers(init.headers)
    calls.push({ path, headers, credentials: init.credentials, body })
    const route = Object.keys(routes).find((p) => path === p)
    if (!route) throw new Error(`unexpected request to ${path}`)
    const out = routes[route](body, headers)
    return out instanceof Response ? out : jsonResponse(out ?? {})
  })
  return { calls, fetch: fetchImpl as unknown as typeof fetch }
}

const token = makeJwt({ sub: 'user-1', email: 'a@example.com', exp: FUTURE_EXP })
/** The session routes: signed in exactly when the request carries the jar's session cookie. */
const sessionRoutes = {
  '/get-session': () => ({ session: { id: 's-1' }, user: { id: 'user-1', email: 'a@example.com' } }),
  '/token': () => ({ token }),
}

const makeClient = (fetchImpl: typeof fetch, overrides: Record<string, unknown> = {}) =>
  new BackendAuthClient({ url: AUTH_URL, fetch: fetchImpl, storageKey: KEY, crossTabSync: false, ...overrides })

const tick = () => new Promise((r) => setTimeout(r, 0))
/** `text` as base64url, the form a hosted sign-in's return path travels in (`amplifygen3_return`). */
const b64 = (text: string) => Buffer.from(text).toString('base64url')

/**
 * A custom store whose getItem is synchronous when the client is created and async from then on,
 * so it switches to memory mid-page, after the client decided how to resolve the store.
 */
function turnsAsync() {
  let reads = 0
  return {
    getItem: () => (reads++ === 0 ? null : Promise.resolve(null)),
    setItem: () => {},
    removeItem: () => {},
  }
}

beforeEach(() => {
  clearSessionStores()
  window.history.replaceState(null, '', '/app?tab=1')
  vi.mocked(navigate).mockReset()
})

describe('the header transport', () => {
  test('is the default in a browser: the jar travels in X-AmplifyGen3-Session, never as browser cookies', async () => {
    const s = server({
      '/sign-in/email': () => withSetSession({ token: 'x' }, 'amplifygen3.session_token=t1.sig; Max-Age=600; Path=/'),
      ...sessionRoutes,
    })
    const { data, error } = await makeClient(s.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(error).toBeNull()
    expect(data.session?.access_token).toBe(token)

    const [signIn, getSession] = s.calls
    expect(signIn.headers.get('x-amplifygen3-session')).toBe('')
    expect(signIn.credentials).toBe('omit')
    expect(getSession.path).toBe('/get-session')
    expect(getSession.headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=t1.sig')
    // The default store is a first-party cookie the app's server reads, not localStorage.
    expect(cookieJar(JAR_KEY)).toHaveProperty(['amplifygen3.session_token', 'value'], 't1.sig')
    expect(localStorage.getItem(JAR_KEY)).toBeNull()
  })

  test("sessionStore: 'localStorage' keeps the jar out of the app's cookies", async () => {
    const s = server({ '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1'), ...sessionRoutes })
    await makeClient(s.fetch, { sessionStore: 'localStorage' }).signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(JSON.parse(localStorage.getItem(JAR_KEY)!)).toHaveProperty(['amplifygen3.session_token', 'value'], 't1')
    expect(cookieJar(JAR_KEY)).toBeNull()
  })

  test('a jar an earlier default left in localStorage moves into the cookie, and stays signed in', async () => {
    localStorage.setItem(JAR_KEY, JSON.stringify({ 'amplifygen3.session_token': { value: 'before-upgrade' } }))
    const s = server(sessionRoutes)
    const { data } = await makeClient(s.fetch).getSession()
    expect(data.session?.access_token).toBe(token)
    expect(s.calls[0].headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=before-upgrade')
    expect(cookieJar(JAR_KEY)).toHaveProperty(['amplifygen3.session_token', 'value'], 'before-upgrade')
    expect(localStorage.getItem(JAR_KEY)).toBeNull()
  })

  test("sessionStore: 'cookie' reads only the cookie: a jar in localStorage is neither read nor moved", async () => {
    localStorage.setItem(JAR_KEY, JSON.stringify({ 'amplifygen3.session_token': { value: 'in-local-storage' } }))
    const s = server(sessionRoutes)
    await makeClient(s.fetch, { sessionStore: 'cookie' }).getSession()
    expect(s.calls.every((c) => !c.headers.get('x-amplifygen3-session'))).toBe(true)
    expect(cookieJar(JAR_KEY)).toBeNull()
    expect(localStorage.getItem(JAR_KEY)).not.toBeNull()
  })

  test('a jar already in the cookie wins over a stale localStorage copy, which is removed', async () => {
    const s = server({ '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=current'), ...sessionRoutes })
    await makeClient(s.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
    localStorage.setItem(JAR_KEY, JSON.stringify({ 'amplifygen3.session_token': { value: 'stale' } }))
    const second = server(sessionRoutes)
    await makeClient(second.fetch).getSession()
    expect(second.calls[0].headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=current')
    expect(localStorage.getItem(JAR_KEY)).toBeNull()
  })

  test('left unset on a page whose cookies are blocked, the jar goes to localStorage without a warning', async () => {
    Object.defineProperty(document, 'cookie', { configurable: true, get: () => '', set: () => {} })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({ '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1'), ...sessionRoutes })
      await makeClient(s.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
      expect(JSON.parse(localStorage.getItem(JAR_KEY)!)).toHaveProperty(['amplifygen3.session_token', 'value'], 't1')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      // The page's own cookie property again, from Document.prototype.
      delete (document as unknown as Record<string, unknown>).cookie
    }
  })

  describe('the default store caps the cookie at one', () => {
    // Base64url of a jar holding this cookie is well past one cookie's CHUNK_LENGTH (3000).
    const big = `cache=${'x'.repeat(4000)}`

    test('a jar too large for one cookie goes to localStorage, with one warning, and still signs in', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const s = server({
          '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1', big),
          ...sessionRoutes,
        })
        const client = makeClient(s.fetch)
        await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })
        await client.getSession()
        expect(cookieJar(JAR_KEY)).toBeNull()
        expect(document.cookie).not.toContain('.session.0')
        expect(JSON.parse(localStorage.getItem(JAR_KEY)!)).toHaveProperty(['amplifygen3.session_token', 'value'], 't1')
        expect(s.calls.at(-1)!.headers.get('x-amplifygen3-session')).toContain('amplifygen3.session_token=t1')
        expect(warn).toHaveBeenCalledTimes(1)
        expect(String(warn.mock.calls[0][0])).toMatch(/does not fit one cookie/)
      } finally {
        warn.mockRestore()
      }
    })

    test('a jar that shrinks back to one cookie moves into it, and leaves localStorage', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const s = server({
        '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1', big),
        '/get-session': () =>
          withSetSession(
            { session: { id: 's-1' }, user: { id: 'user-1', email: 'a@example.com' } },
            'cache=; Max-Age=0'
          ),
        '/token': () => ({ token }),
      })
      const client = makeClient(s.fetch)
      await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })
      await client.getSession()
      expect(cookieJar(JAR_KEY)).toHaveProperty(['amplifygen3.session_token', 'value'], 't1')
      expect(cookieJar(JAR_KEY)).not.toHaveProperty('cache')
      expect(localStorage.getItem(JAR_KEY)).toBeNull()
      vi.mocked(console.warn).mockRestore()
    })

    test('a jar cookie the browser drops without an error is kept in localStorage', async () => {
      const native = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: () => native.get!.call(document),
        // Keeps the store's probe cookie, drops the jar's own, as a browser past its cookie limit does.
        set: (v: string) => void (v.includes('.session=') || native.set!.call(document, v)),
      })
      try {
        const s = server({ '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1'), ...sessionRoutes })
        await makeClient(s.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
        expect(JSON.parse(localStorage.getItem(JAR_KEY)!)).toHaveProperty(['amplifygen3.session_token', 'value'], 't1')
        const second = server(sessionRoutes)
        expect((await makeClient(second.fetch).getSession()).data.session?.access_token).toBe(token)
      } finally {
        delete (document as unknown as Record<string, unknown>).cookie
      }
    })

    test('an earlier default\'s localStorage jar too large for one cookie stays there, and stays signed in', async () => {
      localStorage.setItem(
        JAR_KEY,
        JSON.stringify({ 'amplifygen3.session_token': { value: 'before-upgrade' }, cache: { value: 'x'.repeat(4000) } })
      )
      const s = server(sessionRoutes)
      const { data } = await makeClient(s.fetch).getSession()
      expect(data.session?.access_token).toBe(token)
      expect(s.calls[0].headers.get('x-amplifygen3-session')).toContain('amplifygen3.session_token=before-upgrade')
      expect(cookieJar(JAR_KEY)).toBeNull()
      expect(localStorage.getItem(JAR_KEY)).not.toBeNull()
    })

    test("sessionStore: 'cookie' still splits a large jar into several cookies", async () => {
      const s = server({ '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1', big), ...sessionRoutes })
      await makeClient(s.fetch, { sessionStore: 'cookie' }).signInWithPassword({ email: 'a@example.com', password: 'pw' })
      expect(document.cookie).toContain('.session.0=')
      expect(cookieJar(JAR_KEY)).toHaveProperty(['amplifygen3.session_token', 'value'], 't1')
      expect(localStorage.getItem(JAR_KEY)).toBeNull()
    })
  })

  test('a new client on the page (a reload) is still signed in from the stored jar', async () => {
    const first = server({ '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1'), ...sessionRoutes })
    await makeClient(first.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
    const second = server(sessionRoutes)
    const { data } = await makeClient(second.fetch).getSession()
    expect(data.session?.access_token).toBe(token)
    expect(second.calls[0].headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=t1')
  })

  test("sessionStore: 'memory' keeps nothing in Web Storage", async () => {
    const s = server({ '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1'), ...sessionRoutes })
    const client = makeClient(s.fetch, { sessionStore: 'memory' })
    await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(s.calls[1].headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=t1')
    expect(localStorage.length).toBe(0)
  })

  test("sessionStore: 'cookie' keeps the jar in a first-party cookie the app's server can read", async () => {
    // http://localhost: host-locked where the cookie store keeps a Secure cookie from it, else plain.
    const NAMES = ['__Host-backend-test-auth-token.session', 'backend-test-auth-token.session']
    const jarCookies = () =>
      document.cookie
        .split('; ')
        .filter((c) => NAMES.some((n) => c.startsWith(`${n}=`)))
    const cookieValue = () => jarCookies()[0]?.slice(jarCookies()[0].indexOf('=') + 1)
    const s = server({
      '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1; Max-Age=600'),
      '/sign-out': () => withSetSession({ success: true }, 'amplifygen3.session_token=; Max-Age=0'),
      ...sessionRoutes,
    })
    const client = makeClient(s.fetch, { sessionStore: 'cookie' })

    await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })

    expect(localStorage.getItem(JAR_KEY)).toBeNull()
    expect(jarCookies()).toHaveLength(1)
    expect(document.cookie).not.toContain('__auth_js_cookie_probe__')
    const COOKIE = jarCookies()[0].split('=')[0]
    expect(JSON.parse(Buffer.from(cookieValue()!, 'base64url').toString())['amplifygen3.session_token'].value).toBe(
      't1'
    )
    expect(s.calls[1].headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=t1')

    // A jar the app's server rewrote (setCookies) is what the next request sends.
    const rewritten = JSON.stringify({ 'amplifygen3.session_token': { value: 't2' } })
    document.cookie = `${COOKIE}=${Buffer.from(rewritten).toString('base64url')}; Path=/`
    await client.signOut()
    expect(s.calls.at(-1)!.headers.get('x-amplifygen3-session')).toBe(
      'amplifygen3.session_token=t2'
    )
    expect(cookieValue()).toBeUndefined()
  })

  test("authMode: 'cookie' sends no header and leaves the browser's cookies to it", async () => {
    const s = server({ '/sign-in/email': () => ({}), ...sessionRoutes })
    await makeClient(s.fetch, { authMode: 'cookie' }).signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(s.calls[0].headers.has('x-amplifygen3-session')).toBe(false)
    expect(s.calls[0].credentials).not.toBe('omit')
    expect(localStorage.getItem(JAR_KEY)).toBeNull()
    expect(cookieJar(JAR_KEY)).toBeNull()
  })

  test('sign-out empties the jar', async () => {
    const s = server({
      '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1', 'other=o'),
      '/sign-out': () => withSetSession({ success: true }, 'amplifygen3.session_token=; Max-Age=0'),
      ...sessionRoutes,
    })
    const client = makeClient(s.fetch)
    await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(await client.signOut()).toEqual({ error: null })
    expect(s.calls.at(-1)!.headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=t1; other=o')
    expect(localStorage.getItem(JAR_KEY)).toBeNull()
    expect(cookieJar(JAR_KEY)).toBeNull()
  })
})

describe('a backend that does not answer in token mode', () => {
  // An auth server that predates token mode ignores X-AmplifyGen3-Session and answers with an ordinary
  // Set-Cookie, which a browser does not store from a `credentials: 'omit'` response: the call
  // succeeds, nothing reaches the jar, and every later session read is signed out.
  const user = { id: 'user-1', email: 'a@example.com' }
  const signedOut = { '/get-session': () => null }

  test('sign-in fails with token_mode_unsupported, naming the missing header', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({ '/sign-in/email': () => ({ token: 'x', user }), ...signedOut })
      const { data, error } = await makeClient(s.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
      expect(data.session).toBeNull()
      expect(error).toMatchObject({ name: 'AuthSessionMissingError', code: 'token_mode_unsupported', status: 400 })
      expect(isAuthSessionMissingError(error)).toBe(true)
      expect(error?.message).toMatch(/^Signed in, but .*X-AmplifyGen3-Set-Session/)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  test('sign-in fails the same way when the jar already holds a session from another backend', async () => {
    // Every localhost port shares the default storage key, so a jar left by a newer backend says
    // nothing about this one.
    localStorage.setItem(JAR_KEY, JSON.stringify({ 'amplifygen3.session_token': { value: 'other-backend' } }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({ '/sign-in/email': () => ({ token: 'x', user }), ...signedOut })
      const { error } = await makeClient(s.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
      expect(error).toMatchObject({ code: 'token_mode_unsupported' })
    } finally {
      warn.mockRestore()
    }
  })

  test('a proxy that drops the header fails the sign-in instead of returning the session already in the jar', async () => {
    localStorage.setItem(JAR_KEY, JSON.stringify({ 'amplifygen3.session_token': { value: 'earlier-user' } }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // The backend still reads the jar, so get-session answers with whoever the jar holds.
      const s = server({ '/sign-in/email': () => ({ token: 'x', user }), ...sessionRoutes })
      const { data, error } = await makeClient(s.fetch).signInWithPassword({ email: 'b@example.com', password: 'pw' })
      expect(error).toMatchObject({ code: 'token_mode_unsupported' })
      expect(data.session).toBeNull()
    } finally {
      warn.mockRestore()
    }
  })

  test('a url spelled with an uppercase host and the default port still signs in in token mode', async () => {
    // A current backend answers in token mode only to a request carrying X-AmplifyGen3-Session, and
    // the requests go to the parsed spelling of the url, not the one given here.
    const s = server({
      '/sign-in/email': (_body, headers) =>
        headers.has('x-amplifygen3-session')
          ? withSetSession({ token: 'x', user }, 'amplifygen3.session_token=t1')
          : { token: 'x', user },
      ...sessionRoutes,
    })
    const client = makeClient(s.fetch, { url: 'https://Backend.Example.com:443/auth' })
    const { data, error } = await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(error).toBeNull()
    expect(data.session?.access_token).toBe(token)
    expect(s.calls[0]).toMatchObject({ path: '/sign-in/email', credentials: 'omit' })
  })

  test('a client given the bare origin (the default /auth base path) checks the same responses', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({ '/sign-in/email': () => ({ token: 'x', user }), ...signedOut })
      const client = makeClient(s.fetch, { url: new URL(AUTH_URL).origin })
      const { error } = await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })
      expect(s.calls[0].path).toBe('/sign-in/email')
      expect(error).toMatchObject({ code: 'token_mode_unsupported' })
    } finally {
      warn.mockRestore()
    }
  })

  test('createAuthClient signIn.email reports it too', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({ '/sign-in/email': () => ({ token: 'x', user }), ...signedOut })
      const client = createAuthClient({
        baseURL: AUTH_URL,
        storageKey: KEY,
        crossTabSync: false,
        fetchOnInit: false,
        fetch: s.fetch,
      })
      const { error } = await client.signIn.email({ email: 'a@example.com', password: 'pw' })
      expect(error).toMatchObject({ code: 'token_mode_unsupported' })
    } finally {
      warn.mockRestore()
    }
  })

  test('sign-up that created a session fails, saying the account was created', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({ '/sign-up/email': () => ({ token: 'x', user }), ...signedOut })
      const { data, error } = await makeClient(s.fetch).signUp({ email: 'a@example.com', password: 'pw-12345678' })
      expect(data).toEqual({ user: null, session: null })
      expect(error).toMatchObject({ name: 'AuthSessionMissingError', code: 'token_mode_unsupported' })
      expect(error?.message).toMatch(/^The account was created, but /)
    } finally {
      warn.mockRestore()
    }
  })

  test('sign-up that waits for email verification (no session, token null) is not an error', async () => {
    const s = server({ '/sign-up/email': () => ({ token: null, user }), ...signedOut })
    const { data, error } = await makeClient(s.fetch).signUp({ email: 'a@example.com', password: 'pw-12345678' })
    expect(error).toBeNull()
    expect(data.session).toBeNull()
  })

  test('a two-factor step whose cookie did not come back fails at the password step', async () => {
    // Its verify call would otherwise fail later on a missing two-factor cookie.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({ '/sign-in/email': () => ({ twoFactorRedirect: true, twoFactorMethods: ['totp'] }) })
      const { data, error } = await makeClient(s.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
      expect(data.twoFactorRedirect).toBeUndefined()
      expect(error).toMatchObject({ code: 'token_mode_unsupported' })
      expect(error?.message).toMatch(/next step needs/)
    } finally {
      warn.mockRestore()
    }
  })

  test('a two-factor verify that sets no cookie is not checked: a signed-in user arming a factor gets none', async () => {
    const s = server({ '/two-factor/verify-totp': () => ({ token: 'x', user }), ...sessionRoutes })
    const { error } = await makeClient(s.fetch).twoFactor.verifyTotp({ code: '123456' })
    expect(error).toBeNull()
  })

  test('an email-code sign-in and a passkey start are checked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({
        '/sign-in/email-otp': () => ({ token: 'x', user }),
        '/passkey/generate-authenticate-options': () => ({ challenge: 'c' }),
        ...signedOut,
      })
      const client = makeClient(s.fetch)
      expect((await client.verifyOtp({ email: 'a@example.com', token: '123456' })).error).toMatchObject({
        code: 'token_mode_unsupported',
      })
      // Before the browser prompts for a passkey whose challenge cookie is already lost.
      expect(await client.passkey.startAuthentication()).toMatchObject({
        data: null,
        error: { code: 'token_mode_unsupported' },
      })
    } finally {
      warn.mockRestore()
    }
  })

  test('a backend that answers in token mode signs up, signs in and starts a passkey as before', async () => {
    const s = server({
      '/sign-up/email': () => withSetSession({ token: 'x', user }, 'amplifygen3.session_token=t1'),
      '/sign-in/email': () => withSetSession({ token: 'x', user }, 'amplifygen3.session_token=t2'),
      '/passkey/generate-authenticate-options': () => withSetSession({ challenge: 'c' }, 'passkey-challenge=p1'),
      ...sessionRoutes,
    })
    const client = makeClient(s.fetch)
    expect((await client.signUp({ email: 'a@example.com', password: 'pw-12345678' })).error).toBeNull()
    const { data, error } = await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(error).toBeNull()
    expect(data.session?.access_token).toBe(token)
    expect(await client.passkey.startAuthentication()).toEqual({ data: { challenge: 'c' }, error: null })
  })

  test('a two-factor step from a backend in token mode returns the redirect, not an error', async () => {
    const s = server({
      '/sign-in/email': () =>
        withSetSession({ twoFactorRedirect: true, twoFactorMethods: ['totp'] }, 'two_factor=f1; Max-Age=600'),
    })
    const { data, error } = await makeClient(s.fetch).signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(error).toBeNull()
    expect(data).toMatchObject({ twoFactorRedirect: true, twoFactorMethods: ['totp'] })
  })
})

describe('redirect sign-ins', () => {
  test("an OAuth start asks to be resumed, is marked for the origin's root with the path to go on to, and is bound to the stored verifier, the same one every time", async () => {
    const s = server({ '/sign-in/social': () => ({ url: 'https://github.com/login', redirect: true }) })
    const client = makeClient(s.fetch, { headers: { apikey: 'hpk_v1.test' } })
    const { data } = await client.signInWithOAuth({ provider: 'github', callbackURL: '/done' })
    expect(data.url).toBe('https://github.com/login')
    await client.signInWithOAuth({ provider: 'github' })

    const verifier = localStorage.getItem(VERIFIER_KEY)!
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(s.calls.map((c) => c.headers.get('x-amplifygen3-code-challenge'))).toEqual([
      challengeOf(verifier),
      challengeOf(verifier),
    ])
    expect(s.calls[0].headers.get('apikey')).toBe('hpk_v1.test')
    expect(s.calls.map((c) => c.body.callbackURL)).toEqual([
      `http://localhost/?amplifygen3_mode=token&amplifygen3_return=${b64('/done')}`,
      `http://localhost/?amplifygen3_mode=token&amplifygen3_return=${b64('/app?tab=1')}`,
    ])
    expect(s.calls.map((c) => c.body.amplifygen3Resume)).toEqual([true, true])
  })

  test("linking a provider asks to be resumed, comes back marked to the origin's root, and sends the challenge too", async () => {
    const s = server({ '/link-social': () => ({ url: 'https://github.com/login' }) })
    await makeClient(s.fetch).identities.link({ provider: 'github', callbackURL: '/settings' })
    expect(s.calls[0].headers.get('x-amplifygen3-code-challenge')).toBe(challengeOf(localStorage.getItem(VERIFIER_KEY)!))
    expect(s.calls[0].body).toMatchObject({
      provider: 'github',
      callbackURL: `http://localhost/?amplifygen3_mode=token&amplifygen3_return=${b64('/settings')}`,
      amplifygen3Resume: true,
    })
  })

  test("an OAuth start keeps the flow's state cookie beside the verifier, and nothing else of the jar", async () => {
    const s = server({
      '/sign-in/social': () =>
        withSetSession({ url: 'https://github.com/login' }, '__Host-amplifygen3.state=st.sig; Max-Age=300; Path=/', 'other=o'),
    })
    await makeClient(s.fetch, { sessionStore: 'memory' }).signInWithOAuth({ provider: 'github' })
    expect(JSON.parse(localStorage.getItem(FLOW_KEY)!)).toEqual({
      kind: 'sign-in',
      stateLines: JSON.stringify(['__Host-amplifygen3.state=st.sig; Max-Age=300; Path=/']),
    })
  })

  test("magic-link and verification-email links come back marked to the origin's root, with the path to go on to", async () => {
    const s = server({ '/sign-in/magic-link': () => ({ status: true }), '/send-verification-email': () => ({}) })
    const client = makeClient(s.fetch)
    await client.signInWithMagicLink({ email: 'a@example.com', callbackURL: 'https://app.example.com/in' })
    await client.resendVerificationEmail('a@example.com')
    expect(s.calls.map((c) => c.body.callbackURL)).toEqual([
      `https://app.example.com/?amplifygen3_mode=token&amplifygen3_return=${b64('/in')}`,
      `http://localhost/?amplifygen3_mode=token&amplifygen3_return=${b64('/app?tab=1')}`,
    ])
  })

  test("a callback on the root carries no path to go on to, an earlier flow's parameters stay behind, and a URL with no root is marked in place", async () => {
    const s = server({ '/sign-in/magic-link': () => ({ status: true }) })
    const client = makeClient(s.fetch)
    for (const callbackURL of [
      'https://app.example.com/',
      'https://app.example.com/page?x=1&amplifygen3_mode=token&amplifygen3_challenge=old&amplifygen3_return=b2xk&amplifygen3_code=c&amplifygen3_resume=h#top',
      'myapp://done?amplifygen3_code=c',
    ]) {
      await client.signInWithMagicLink({ email: 'a@example.com', callbackURL })
    }
    expect(s.calls.map((c) => c.body.callbackURL)).toEqual([
      'https://app.example.com/?amplifygen3_mode=token',
      `https://app.example.com/?amplifygen3_mode=token&amplifygen3_return=${b64('/page?x=1#top')}`,
      'myapp://done?amplifygen3_mode=token',
    ])
  })

  test("a sign-up's verification link comes back marked to the origin's root; without a callbackURL the backend picks its landing page", async () => {
    const s = server({
      '/sign-up/email': () => ({ token: null, user: { id: 'user-1', email: 'a@example.com' } }),
      '/get-session': () => null,
    })
    const client = makeClient(s.fetch)
    await client.signUp({ email: 'a@example.com', password: 'pw-12345678', callbackURL: 'https://app.example.com/in' })
    await client.signUp({ email: 'b@example.com', password: 'pw-12345678' })
    // A page of the backend's own origin takes no code, so the link ends on that page.
    const ownPage = new URL('/auth/callback/verified', AUTH_URL).href
    await client.signUp({ email: 'c@example.com', password: 'pw-12345678', callbackURL: ownPage })
    const signUps = s.calls.filter((c) => c.path === '/sign-up/email')
    expect(signUps.map((c) => c.body.callbackURL)).toEqual([
      `https://app.example.com/?amplifygen3_mode=token&amplifygen3_return=${b64('/in')}`,
      undefined,
      `${ownPage}?amplifygen3_mode=token`,
    ])
  })

  test('cookie mode leaves callback URLs alone and sends no challenge', async () => {
    const s = server({
      '/sign-in/social': () => ({ url: 'u' }),
      '/sign-in/magic-link': () => ({}),
      '/sign-up/email': () => ({ token: null, user: { id: 'user-1', email: 'a@example.com' } }),
      ...sessionRoutes,
    })
    const client = makeClient(s.fetch, { authMode: 'cookie' })
    await client.signInWithOAuth({ provider: 'github', callbackURL: '/done' })
    await client.signInWithMagicLink({ email: 'a@example.com' })
    await client.signUp({ email: 'a@example.com', password: 'pw-12345678', callbackURL: '/verified' })
    expect(s.calls[0].body.callbackURL).toBe('/done')
    expect(s.calls[0].headers.has('x-amplifygen3-code-challenge')).toBe(false)
    expect(s.calls[1].body.callbackURL).toBeUndefined()
    expect(s.calls.find((c) => c.path === '/sign-up/email')?.body.callbackURL).toBe('/verified')
    expect(localStorage.getItem(VERIFIER_KEY)).toBeNull()
  })

  const hostedClient = () =>
    createAuthClient({
      baseURL: AUTH_URL,
      headers: { apikey: 'hpk_v1.abc.def' },
      storageKey: KEY,
      crossTabSync: false,
      fetchOnInit: false,
      fetch: server({}).fetch,
    })
  const hostedRedirect = (href: string) => new URL(new URL(href).searchParams.get('redirect_uri')!)

  test("the hosted sign-in URL returns to the origin's root, marked, bound to the same challenge, carrying the path to go on to", () => {
    const client = hostedClient()
    const first = hostedRedirect(client.hostedSignInUrl({ redirectUri: 'https://app.example.com/after?x=1#top' }))
    const again = hostedRedirect(client.hostedSignInUrl({ redirectUri: 'https://app.example.com/after?x=1#top' }))
    expect(first.href).toBe(again.href)
    const challenge = challengeOf(localStorage.getItem(VERIFIER_KEY)!)
    expect(first.href).toBe(
      `https://app.example.com/?amplifygen3_mode=token&amplifygen3_challenge=${challenge}&amplifygen3_return=${b64('/after?x=1#top')}`
    )
  })

  test("a hosted sign-in URL from a page that still carries an earlier flow's parameters leaves them behind", () => {
    const client = hostedClient()
    const back = hostedRedirect(
      client.hostedSignInUrl({
        redirectUri:
          'https://app.example.com/page?x=1&amplifygen3_mode=token&amplifygen3_challenge=old&amplifygen3_return=%2Fold&amplifygen3_code=c&amplifygen3_resume=h',
      })
    )
    expect(back.searchParams.get('amplifygen3_return')).toBe(b64('/page?x=1'))
    expect(back.searchParams.get('amplifygen3_challenge')).toBe(challengeOf(localStorage.getItem(VERIFIER_KEY)!))
  })

  test('a hosted sign-in URL for the root itself carries no path to go on to', () => {
    const client = hostedClient()
    for (const redirectUri of ['https://app.example.com', 'https://app.example.com/']) {
      const back = hostedRedirect(client.hostedSignInUrl({ redirectUri }))
      expect(`${back.origin}${back.pathname}`).toBe('https://app.example.com/')
      expect([...back.searchParams.keys()]).toEqual(['amplifygen3_mode', 'amplifygen3_challenge'])
    }
  })
})

describe('the code on the redirect back', () => {
  test('is exchanged on page load with the verifier, stripped from the URL, and signs the page in', async () => {
    localStorage.setItem(VERIFIER_KEY, 'v'.repeat(43))
    window.history.replaceState(null, '', '/done?x=1&amplifygen3_code=c0de')
    const s = server({
      '/token-mode/exchange': () => withSetSession({ user: { id: 'user-1' } }, 'amplifygen3.session_token=t9'),
      ...sessionRoutes,
    })
    const client = makeClient(s.fetch)
    expect(window.location.search).toBe('?x=1')
    const events: string[] = []
    client.onAuthStateChange((event) => {
      events.push(event)
    })

    const { data } = await client.getSession()
    expect(data.session?.access_token).toBe(token)
    expect(s.calls[0]).toMatchObject({ path: '/token-mode/exchange', body: { code: 'c0de', verifier: 'v'.repeat(43) } })
    expect(s.calls[1].headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=t9')
    expect(localStorage.getItem(VERIFIER_KEY)).toBeNull()
    await tick()
    expect(events).toEqual(['INITIAL_SESSION', 'SIGNED_IN'])
  })

  test('an email-link code is exchanged without a verifier', async () => {
    window.history.replaceState(null, '', '/done?amplifygen3_code=e1')
    const s = server({ '/token-mode/exchange': () => withSetSession({}, 'amplifygen3.session_token=t2'), ...sessionRoutes })
    await makeClient(s.fetch).getSession()
    expect(s.calls[0].body).toEqual({ code: 'e1' })
  })

  test('a refused code leaves the page signed out, with a warning, and spends the verifier', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    localStorage.setItem(VERIFIER_KEY, 'v'.repeat(43))
    window.history.replaceState(null, '', '/done?amplifygen3_code=bad')
    const s = server({
      '/token-mode/exchange': () => jsonResponse({ code: 'INVALID_CODE', message: 'The code is invalid' }, 401),
      '/get-session': () => null,
    })
    const { data } = await makeClient(s.fetch).getSession()
    expect(data.session).toBeNull()
    expect(localStorage.getItem(VERIFIER_KEY)).toBeNull()
    expect(String(warn.mock.calls[0][0])).toMatch(/not redeemed/)
    warn.mockRestore()
  })

  test('a transport failure during the exchange is also only a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    window.history.replaceState(null, '', '/done?amplifygen3_code=c')
    let first = true
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      if (first) {
        first = false
        throw new TypeError('network down')
      }
      return server({ '/get-session': () => null }).fetch(url as string, init)
    }) as typeof fetch
    const { data } = await makeClient(fetchImpl).getSession()
    expect(data.session).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  test('cookie mode leaves a code on the URL alone, and refuses an explicit exchange', async () => {
    window.history.replaceState(null, '', '/done?amplifygen3_code=c')
    const s = server({})
    const client = makeClient(s.fetch, { authMode: 'cookie' })
    expect(window.location.search).toBe('?amplifygen3_code=c')
    const { error } = await client.exchangeCodeForSession('c')
    expect(error).toMatchObject({ code: 'token_mode_required', status: 400 })
    expect(s.calls).toEqual([])
  })
})

describe('the path a hosted sign-in goes on to', () => {
  const exchanged = () =>
    server({ '/token-mode/exchange': () => withSetSession({ user: { id: 'user-1' } }, 'amplifygen3.session_token=t9'), ...sessionRoutes })

  /**
   * Load the root with a code and `amplifygen3_return` carrying the path `value` (or the `raw`
   * parameter value), let the client spend it, and return where it went and the jar as it was when
   * it left.
   */
  async function landWith(value: string | { raw: string }, overrides: Record<string, unknown> = {}, s = exchanged()) {
    let jarAtNavigate: string | null = null
    vi.mocked(navigate).mockImplementation(() => {
      jarAtNavigate = JSON.stringify(cookieJar(JAR_KEY))
    })
    const param = typeof value === 'string' ? b64(value) : value.raw
    window.history.replaceState(null, '', `/?amplifygen3_return=${encodeURIComponent(param)}&amplifygen3_code=c0de`)
    const client = makeClient(s.fetch, overrides)
    const { data } = await client.getSession()
    await tick()
    return { data, calls: s.calls, went: vi.mocked(navigate).mock.calls.map(([href]) => href), jarAtNavigate }
  }

  /** The redirect URI a hosted sign-in for `redirectUri` sends, as the page lands on it. */
  const hostedLanding = (redirectUri: string) => new URL(makeClient(server({}).fetch)._hostedRedirectURI(redirectUri))

  test('after the code is spent the page goes on to the path, with the code and the path off the address bar', async () => {
    const { data, calls, went, jarAtNavigate } = await landWith('/app/dashboard?tab=2#top')
    expect(calls[0]).toMatchObject({ path: '/token-mode/exchange', body: { code: 'c0de' } })
    expect(data.session?.access_token).toBe(token)
    expect(window.location.search).toBe('')
    expect(went).toEqual(['http://localhost/app/dashboard?tab=2#top'])
    // A load before the exchange ends would burn the code with nothing kept.
    expect(jarAtNavigate, 'the jar as the page left').not.toBe('null')
    expect(JSON.parse(jarAtNavigate!)).toHaveProperty(['amplifygen3.session_token', 'value'], 't9')
  })

  test("the path survives the second decode BetterAuth's magic-link verify gives its callback URL", async () => {
    const landing = hostedLanding('http://localhost/app?tab=2&x=1#sec')
    // The verify route decodes the callback URL the router already decoded, then redirects to it
    // with the code in place of the marker and challenge.
    const back = new URL(decodeURIComponent(landing.href))
    back.searchParams.delete('amplifygen3_mode')
    back.searchParams.delete('amplifygen3_challenge')
    back.searchParams.set('amplifygen3_code', 'c0de')
    window.history.replaceState(null, '', `${back.pathname}${back.search}${back.hash}`)
    makeClient(exchanged().fetch)
    await vi.waitFor(() => expect(vi.mocked(navigate)).toHaveBeenCalled())
    expect(vi.mocked(navigate).mock.calls).toEqual([['http://localhost/app?tab=2&x=1#sec']])
  })

  test('a landing that brought no code (a verification link signs nobody in) goes on to the path, the hosted parameters off the address bar', async () => {
    const landing = hostedLanding('http://localhost/welcome?step=2#top')
    window.history.replaceState(null, '', `${landing.pathname}${landing.search}`)
    const s = server({ '/get-session': () => null })
    const client = makeClient(s.fetch)
    expect(window.location.search).toBe('')
    expect(vi.mocked(navigate).mock.calls).toEqual([['http://localhost/welcome?step=2#top']])
    const { data } = await client.getSession()
    expect(data.session).toBeNull()
    expect(s.calls.map((c) => c.path)).not.toContain('/token-mode/exchange')
  })

  test("a landing that brought an error and no code goes on with the error; one whose path is not the page's own stays", () => {
    const landing = hostedLanding('http://localhost/welcome?step=2#top')
    window.history.replaceState(null, '', `${landing.pathname}${landing.search}&error=USER_NOT_FOUND`)
    makeClient(server({}).fetch)
    expect(vi.mocked(navigate).mock.calls).toEqual([['http://localhost/welcome?step=2&error=USER_NOT_FOUND#top']])

    vi.mocked(navigate).mockReset()
    window.history.replaceState(null, '', `/?amplifygen3_mode=token&amplifygen3_return=${b64('//evil.example.com/x')}`)
    makeClient(server({}).fetch)
    expect(vi.mocked(navigate)).not.toHaveBeenCalled()
    expect(window.location.search).toBe('')
  })

  test('a landing that brought no code and carries only the marker stays, with the marker off the address bar', () => {
    window.history.replaceState(null, '', '/?x=1&amplifygen3_mode=token')
    makeClient(server({}).fetch)
    expect(vi.mocked(navigate)).not.toHaveBeenCalled()
    expect(window.location.search).toBe('?x=1')
  })

  test('a landing on the root itself that brought no code stays, with the hosted parameters off the address bar', () => {
    const landing = hostedLanding('http://localhost/')
    window.history.replaceState(null, '', `${landing.pathname}${landing.search}`)
    expect(window.location.search).toMatch(/amplifygen3_challenge=/)
    makeClient(server({}).fetch)
    expect(vi.mocked(navigate)).not.toHaveBeenCalled()
    expect(window.location.search).toBe('')
  })

  test('a path that carries a code or a resume handle goes on without them', async () => {
    const { went } = await landWith('/next?amplifygen3_code=other&amplifygen3_resume=h&x=1')
    expect(went).toEqual(['http://localhost/next?x=1'])
  })

  test('only a path on the page\'s own origin is followed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const refused = [
      '//evil.example.com/x',
      '/..//evil.example.com',
      '/\\evil.example.com',
      '\\\\evil.example.com',
      '/\t/evil.example.com',
      '/\n/evil.example.com',
      'https://evil.example.com/',
      'http://localhost/elsewhere',
      'javascript:alert(1)',
      'evil.example.com',
      'next',
      ' /next',
      '',
      // Not base64url of text: a bare path, padding, a byte that is no UTF-8.
      { raw: '/app' },
      { raw: b64('/app') + '==' },
      { raw: '_w' },
    ]
    try {
      for (const value of refused) {
        vi.mocked(navigate).mockClear()
        const { went } = await landWith(value)
        expect(went, JSON.stringify(value)).toEqual([])
      }
    } finally {
      warn.mockRestore()
    }
  })

  test('a refused code still goes on to the path, signed out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const s = server({
      '/token-mode/exchange': () => jsonResponse({ code: 'INVALID_CODE', message: 'The code is invalid' }, 401),
      '/get-session': () => null,
    })
    try {
      const { data, went } = await landWith('/app', {}, s)
      expect(data.session).toBeNull()
      expect(went).toEqual(['http://localhost/app'])
    } finally {
      warn.mockRestore()
    }
  })

  test('a session kept in memory shows the path in the address bar without a load, which would lose it', async () => {
    const { data, went } = await landWith('/app/dashboard?tab=2#top', { sessionStore: 'memory' })
    expect(data.session?.access_token).toBe(token)
    expect(went).toEqual([])
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/app/dashboard?tab=2#top')
  })

  test('a custom store that switches to memory during the exchange shows the path instead of loading it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { data, went } = await landWith('/app/dashboard?tab=2#top', { sessionStore: turnsAsync() })
      expect(data.session?.access_token).toBe(token)
      expect(went).toEqual([])
      expect(window.location.pathname + window.location.search + window.location.hash).toBe('/app/dashboard?tab=2#top')
      expect(String(warn.mock.calls[0][0])).toMatch(/sessionStore\.getItem returned a Promise/)
    } finally {
      warn.mockRestore()
    }
  })

  test('a memory jar shows the path as the client is created, so a router mounted after it and the SIGNED_IN listeners see it', async () => {
    const here = () => window.location.pathname + window.location.search + window.location.hash
    window.history.replaceState(null, '', `/?amplifygen3_return=${encodeURIComponent(b64('/app/dashboard?tab=2#top'))}&amplifygen3_code=c0de`)
    const client = makeClient(exchanged().fetch, { sessionStore: 'memory' })
    // Before any reply: a router that mounts now reads the path the sign-in asked for.
    expect(here()).toBe('/app/dashboard?tab=2#top')
    const atSignedIn: string[] = []
    client.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN') atSignedIn.push(here())
    })
    const { data } = await client.getSession()
    await tick()
    expect(data.session?.access_token).toBe(token)
    expect(atSignedIn).toEqual(['/app/dashboard?tab=2#top'])
    expect(vi.mocked(navigate)).not.toHaveBeenCalled()
  })

  test('cookie mode leaves the address bar alone and goes nowhere', async () => {
    window.history.replaceState(null, '', '/?amplifygen3_return=%2Fapp&amplifygen3_code=c')
    makeClient(server({}).fetch, { authMode: 'cookie' })
    await tick()
    expect(window.location.search).toBe('?amplifygen3_return=%2Fapp&amplifygen3_code=c')
    expect(vi.mocked(navigate)).not.toHaveBeenCalled()
  })
})

describe('the resume on the redirect back', () => {
  test('a resumed link with no kept flow (another tab took it) announces no new sign-in', async () => {
    localStorage.setItem(JAR_KEY, JSON.stringify({ 'amplifygen3.session_token': { value: 't1' } }))
    window.history.replaceState(null, '', '/settings?amplifygen3_resume=h5')
    const s = server({ '/token-mode/resume': () => ({ redirectTo: 'http://localhost/settings' }), ...sessionRoutes })
    const client = makeClient(s.fetch)
    const events: string[] = []
    client.onAuthStateChange((event) => {
      events.push(event)
    })
    await client.getSession()
    await tick()
    expect(events).toEqual(['INITIAL_SESSION'])
  })

  test('an OAuth start whose answer keeps no state cookie forgets an earlier kept flow', async () => {
    localStorage.setItem(FLOW_KEY, JSON.stringify({ kind: 'sign-in', stateLines: '[]' }))
    const s = server({ '/sign-in/social': () => ({ url: 'https://github.com/login' }) })
    await makeClient(s.fetch).signInWithOAuth({ provider: 'github' })
    expect(localStorage.getItem(FLOW_KEY)).toBeNull()
  })

  const keepFlow = (kind: 'sign-in' | 'link') =>
    localStorage.setItem(FLOW_KEY, JSON.stringify({ kind, stateLines: JSON.stringify(['__Host-amplifygen3.state=st.sig; Max-Age=300']) }))

  test("resumes the parked sign-in on page load with the flow's state cookie, strips the handle, and signs the page in", async () => {
    keepFlow('sign-in')
    window.history.replaceState(null, '', '/done?x=1&amplifygen3_resume=h1')
    const s = server({
      '/token-mode/resume': () =>
        withSetSession({ redirectTo: 'http://localhost/done?x=1' }, 'amplifygen3.session_token=t9', '__Host-amplifygen3.state=; Max-Age=0'),
      ...sessionRoutes,
    })
    // A memory jar did not outlive the provider's redirect: the kept state cookie stands in.
    const client = makeClient(s.fetch, { sessionStore: 'memory' })
    expect(window.location.search).toBe('?x=1')
    const events: string[] = []
    client.onAuthStateChange((event) => {
      events.push(event)
    })

    const { data } = await client.getSession()
    expect(data.session?.access_token).toBe(token)
    expect(s.calls[0]).toMatchObject({ path: '/token-mode/resume', body: { handle: 'h1' } })
    expect(s.calls[0].headers.get('x-amplifygen3-session')).toBe('__Host-amplifygen3.state=st.sig')
    expect(s.calls[1].headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=t9')
    expect(localStorage.getItem(FLOW_KEY)).toBeNull()
    await tick()
    expect(events).toEqual(['INITIAL_SESSION', 'SIGNED_IN'])
  })

  test('a resume whose custom store switched to memory shows the callback page instead of loading it, keeping the session', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      keepFlow('sign-in')
      window.history.replaceState(null, '', '/done?amplifygen3_resume=h1')
      const s = server({
        '/token-mode/resume': () =>
          withSetSession({ redirectTo: 'http://localhost/welcome?step=2' }, 'amplifygen3.session_token=t9', '__Host-amplifygen3.state=; Max-Age=0'),
        ...sessionRoutes,
      })
      const client = makeClient(s.fetch, { sessionStore: turnsAsync() })
      const { data } = await client.getSession()
      await tick()
      expect(data.session?.access_token).toBe(token)
      expect(vi.mocked(navigate)).not.toHaveBeenCalled()
      expect(window.location.pathname + window.location.search).toBe('/welcome?step=2')
      expect(String(warn.mock.calls[0][0])).toMatch(/sessionStore\.getItem returned a Promise/)
    } finally {
      warn.mockRestore()
    }
  })

  test('a resumed link keeps the session the page had and announces no new sign-in', async () => {
    localStorage.setItem(JAR_KEY, JSON.stringify({ 'amplifygen3.session_token': { value: 't1' } }))
    keepFlow('link')
    window.history.replaceState(null, '', '/settings?amplifygen3_resume=h2')
    const s = server({ '/token-mode/resume': () => ({ redirectTo: 'http://localhost/settings' }), ...sessionRoutes })
    const client = makeClient(s.fetch)
    const events: string[] = []
    client.onAuthStateChange((event) => {
      events.push(event)
    })
    const { data } = await client.getSession()
    expect(data.session?.access_token).toBe(token)
    expect(s.calls[0].headers.get('x-amplifygen3-session')).toBe('amplifygen3.session_token=t1; __Host-amplifygen3.state=st.sig')
    await tick()
    expect(events).toEqual(['INITIAL_SESSION'])
  })

  test("the identities calls on the link's return page wait for the resume, so they see the new link", async () => {
    localStorage.setItem(JAR_KEY, JSON.stringify({ 'amplifygen3.session_token': { value: 't1' } }))
    keepFlow('link')
    window.history.replaceState(null, '', '/settings?amplifygen3_resume=h6')
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let linked = false
    const s = server({
      '/token-mode/resume': () => {
        linked = true
        return { redirectTo: 'http://localhost/settings' }
      },
      '/list-accounts': () =>
        linked ? [{ id: 'a-1', providerId: 'credential' }, { id: 'a-2', providerId: 'oidc' }] : [{ id: 'a-1', providerId: 'credential' }],
      '/unlink-account': () => ({ status: true }),
      '/link-social': () => ({ url: 'https://idp.example/authorize', redirect: true }),
      ...sessionRoutes,
    })
    // The resume's answer is held until release(), as on a page whose resume is still in flight.
    const slowResume = (async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith('/token-mode/resume')) await held
      return s.fetch(url as RequestInfo, init)
    }) as typeof fetch
    const client = makeClient(slowResume)

    const listing = client.identities.list()
    const unlinking = client.identities.unlink({ accountId: 'a-2' })
    const linking = client.identities.link({ provider: 'other' })
    await tick()
    release()

    expect((await listing).data.accounts.map((a) => a.providerId)).toEqual(['credential', 'oidc'])
    expect((await unlinking).error).toBeNull()
    expect((await linking).error).toBeNull()
    const order = s.calls.map((c) => c.path)
    const resumedAt = order.indexOf('/token-mode/resume')
    for (const path of ['/list-accounts', '/unlink-account', '/link-social']) {
      expect(order.indexOf(path)).toBeGreaterThan(resumedAt)
    }
  })

  test('a refused resume leaves the page signed out, with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    window.history.replaceState(null, '', '/done?amplifygen3_resume=h3')
    const s = server({
      '/token-mode/resume': () => jsonResponse({ code: 'INVALID_RESUME_HANDLE', message: 'invalid' }, 401),
      '/get-session': () => null,
    })
    const { data } = await makeClient(s.fetch).getSession()
    expect(data.session).toBeNull()
    expect(String(warn.mock.calls[0][0])).toMatch(/not completed/)
    await tick()
    expect(vi.mocked(navigate)).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  test("a refused or failed resume on the origin's root still goes on to the path the landing carries, whatever the jar", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const back = b64('/settings?tab=2#linked')
    const refused = () => jsonResponse({ code: 'INVALID_RESUME_HANDLE', message: 'invalid' }, 401)
    const failed = () => jsonResponse({ message: 'internal server error' }, 500)
    const unreachable = () => {
      throw new TypeError('Failed to fetch')
    }
    try {
      for (const [answer, sessionStore] of [
        [refused, 'localStorage'],
        // Nothing came back, so a page load loses nothing, even from a jar that does not outlive it.
        [refused, 'memory'],
        [failed, 'localStorage'],
        [unreachable, 'localStorage'],
      ] as const) {
        const what = `${answer.name} ${sessionStore}`
        vi.mocked(navigate).mockReset()
        keepFlow('link')
        window.history.replaceState(null, '', `/?amplifygen3_return=${back}&amplifygen3_resume=h9`)
        const s = server({ '/token-mode/resume': answer, '/get-session': () => null })
        const { data } = await makeClient(s.fetch, { sessionStore }).getSession()
        await tick()
        expect(data.session, what).toBeNull()
        // No landing parameter stays; a memory jar already shows the landing's own path.
        expect(window.location.search, what).not.toMatch(/amplifygen3_/)
        expect(vi.mocked(navigate).mock.calls, what).toEqual([['http://localhost/settings?tab=2#linked']])
      }
    } finally {
      warn.mockRestore()
    }
  })

  test("a resumed callback that failed (another browser's flow) comes back as its error", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    window.history.replaceState(null, '', '/done?amplifygen3_resume=h4')
    const s = server({ '/token-mode/resume': () => ({ redirectTo: 'http://localhost/done?error=state_mismatch' }), '/get-session': () => null })
    await makeClient(s.fetch).getSession()
    expect(warn.mock.calls[0][1]).toMatchObject({ code: 'state_mismatch', status: 400 })
    warn.mockRestore()
  })

  test("a resume whose callback is the origin's root goes straight on to the path the start named, with its error if any", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const back = b64('/settings?tab=2#linked')
    try {
      for (const [redirectTo, went] of [
        [`http://localhost/?amplifygen3_return=${back}`, 'http://localhost/settings?tab=2#linked'],
        [`http://localhost/?amplifygen3_return=${back}&error=state_mismatch`, 'http://localhost/settings?tab=2&error=state_mismatch#linked'],
        // A callback on another page, as an older client sends it: that page.
        ['http://localhost/settings?tab=3', 'http://localhost/settings?tab=3'],
      ]) {
        vi.mocked(navigate).mockReset()
        keepFlow('sign-in')
        window.history.replaceState(null, '', `/?amplifygen3_return=${back}&amplifygen3_resume=h7`)
        const s = server({ '/token-mode/resume': () => withSetSession({ redirectTo }, 'amplifygen3.session_token=t9'), ...sessionRoutes })
        await makeClient(s.fetch).getSession()
        await tick()
        expect(vi.mocked(navigate).mock.calls, redirectTo).toEqual([[went]])
      }
      // A callback that is the root itself, or whose return is no path on its origin: this page,
      // the landing's parameters dropped, so no load.
      for (const redirectTo of ['http://localhost/?amplifygen3_mode=token', `http://localhost/?amplifygen3_return=${b64('//evil.example.com/x')}`]) {
        vi.mocked(navigate).mockReset()
        keepFlow('sign-in')
        window.history.replaceState(null, '', '/?amplifygen3_resume=h8')
        const s = server({ '/token-mode/resume': () => withSetSession({ redirectTo }, 'amplifygen3.session_token=t9'), ...sessionRoutes })
        await makeClient(s.fetch).getSession()
        await tick()
        expect(vi.mocked(navigate), redirectTo).not.toHaveBeenCalled()
      }
    } finally {
      warn.mockRestore()
    }
  })

  test('a resume kept in memory shows the path the start named without a load', async () => {
    const back = b64('/settings?tab=2#linked')
    keepFlow('sign-in')
    window.history.replaceState(null, '', `/?amplifygen3_return=${back}&amplifygen3_resume=h9`)
    const s = server({
      '/token-mode/resume': () => withSetSession({ redirectTo: `http://localhost/?amplifygen3_return=${back}` }, 'amplifygen3.session_token=t9'),
      ...sessionRoutes,
    })
    const { data } = await makeClient(s.fetch, { sessionStore: 'memory' }).getSession()
    await tick()
    expect(data.session?.access_token).toBe(token)
    expect(vi.mocked(navigate)).not.toHaveBeenCalled()
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/settings?tab=2#linked')
  })

  test('a resume kept in memory shows the path before the resume, so its SIGNED_IN listeners see it', async () => {
    const here = () => window.location.pathname + window.location.search + window.location.hash
    const back = b64('/settings?tab=2#linked')
    keepFlow('sign-in')
    window.history.replaceState(null, '', `/?amplifygen3_return=${back}&amplifygen3_resume=h9`)
    const s = server({
      '/token-mode/resume': () => withSetSession({ redirectTo: `http://localhost/?amplifygen3_return=${back}` }, 'amplifygen3.session_token=t9'),
      ...sessionRoutes,
    })
    const client = makeClient(s.fetch, { sessionStore: 'memory' })
    expect(here()).toBe('/settings?tab=2#linked')
    const atSignedIn: string[] = []
    client.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN') atSignedIn.push(here())
    })
    const { data } = await client.getSession()
    await tick()
    expect(data.session?.access_token).toBe(token)
    expect(atSignedIn).toEqual(['/settings?tab=2#linked'])
    expect(vi.mocked(navigate)).not.toHaveBeenCalled()
  })

  test('cookie mode leaves a resume handle on the URL alone', () => {
    window.history.replaceState(null, '', '/done?amplifygen3_resume=h')
    const s = server({})
    makeClient(s.fetch, { authMode: 'cookie' })
    expect(window.location.search).toBe('?amplifygen3_resume=h')
    expect(s.calls).toEqual([])
  })
})

describe('a session read while a sign-in is in flight', () => {
  test('waits for the sign-up and returns its session, carried by the jar', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    // Signed in exactly when the request carries the jar's cookie, which only the sign-up sets.
    const signedIn = (h: Headers) => (h.get('x-amplifygen3-session') ?? '').includes('amplifygen3.session_token=')
    const s = server({
      '/sign-up/email': () => withSetSession({}, 'amplifygen3.session_token=t1'),
      '/get-session': () => ({ session: { id: 's-1' }, user: { id: 'user-1' } }),
      '/token': () => ({ token }),
    })
    // The sign-up's answer is held until release().
    const slowSignUp = (async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith('/sign-up/email')) await held
      return s.fetch(url as RequestInfo, init)
    }) as typeof fetch
    const client = makeClient(slowSignUp)

    const signingUp = client.signUp({ email: 'a@example.com', password: 'pw-12345678' })
    await tick()
    const reading = client.getSession()
    await tick()
    release()

    expect((await reading).data.session?.access_token).toBe(token)
    expect((await signingUp).error).toBeNull()
    // Every session read went out after the sign-up, with the jar's cookie.
    const reads = s.calls.filter((c) => c.path === '/get-session')
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((c) => signedIn(c.headers))).toBe(true)
  })
})

describe('the redirect exchange and its listeners', () => {
  test('a SIGNED_IN listener that awaits a refresh does not deadlock the page', async () => {
    window.history.replaceState(null, '', '/done?amplifygen3_code=e1')
    const s = server({
      '/token-mode/exchange': () => withSetSession({ user: { id: 'user-1' } }, 'amplifygen3.session_token=t9'),
      ...sessionRoutes,
    })
    const client = makeClient(s.fetch)
    let refreshed!: (token: string | undefined) => void
    const refresh = new Promise<string | undefined>((resolve) => (refreshed = resolve))
    client.onAuthStateChange(async (event) => {
      if (event === 'SIGNED_IN') refreshed((await client.refreshSession()).data.session?.access_token)
    })

    // A refresh that waited on the exchange's listeners would deadlock: the listener waits on
    // the refresh, the refresh on the exchange, the exchange on the listener.
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      refresh,
      new Promise((resolve) => (timer = setTimeout(() => resolve('deadlocked'), 2000))),
    ])
    clearTimeout(timer)
    expect(outcome).toBe(token)
  })

  test('a redirect page still signs in when the browser refuses the URL rewrite', async () => {
    window.history.replaceState(null, '', '/done?amplifygen3_code=e1')
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {
      throw new DOMException('too many calls', 'SecurityError')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = server({
        '/token-mode/exchange': () => withSetSession({ user: { id: 'user-1' } }, 'amplifygen3.session_token=t9'),
        ...sessionRoutes,
      })
      const { data } = await makeClient(s.fetch).getSession()
      expect(data.session?.access_token).toBe(token)
    } finally {
      replace.mockRestore()
      warn.mockRestore()
    }
  })

  test('a redirect exchange that never answers holds reads only up to the wait limit', async () => {
    window.history.replaceState(null, '', '/done?amplifygen3_code=e1')
    vi.useFakeTimers()
    try {
      const s = server({ '/get-session': () => null })
      // The exchange request never answers.
      const hangingExchange = ((url: unknown, init?: RequestInit) =>
        String(url).endsWith('/token-mode/exchange')
          ? new Promise<Response>(() => {})
          : s.fetch(url as RequestInfo, init)) as typeof fetch
      const client = makeClient(hangingExchange)
      let settled = false
      const reading = client.getSession().then((r) => {
        settled = true
        return r
      })
      await vi.advanceTimersByTimeAsync(PENDING_SIGN_IN_WAIT_MS - 1)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect((await reading).data.session).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the default mode', () => {
  test("is token mode for a backend on another host, cookie mode for one on the page's own host", () => {
    expect(defaultAuthMode('https://backend.example.com/auth', 'https://app.example.com/')).toBe('token')
    expect(defaultAuthMode('https://api.example.com/auth', 'https://example.com/')).toBe('token')
    expect(defaultAuthMode('http://localhost:3000/auth', 'http://localhost:5173/')).toBe('cookie')
    expect(defaultAuthMode('https://app.example.com/backend/auth', 'https://app.example.com/x')).toBe('cookie')
    expect(defaultAuthMode('/backend/auth', 'https://app.example.com/x')).toBe('cookie')
    expect(defaultAuthMode('https://localhost:3000/auth', 'http://localhost:5173/')).toBe('token')
    expect(defaultAuthMode('http://127.0.0.1:3000/auth', 'http://localhost:5173/')).toBe('token')
    expect(defaultAuthMode('https://backend.example.com/auth', undefined)).toBe('cookie')
  })

  test("a local backend on another port of the page's host uses the browser's cookies", async () => {
    const LOCAL = 'http://localhost:3000/auth'
    const s = server({ '/sign-in/email': () => ({ token: 'x' }), ...sessionRoutes }, LOCAL)
    const client = new BackendAuthClient({ url: LOCAL, fetch: s.fetch, storageKey: KEY, crossTabSync: false })
    const { error } = await client.signInWithPassword({ email: 'a@example.com', password: 'pw' })
    expect(error).toBeNull()
    expect(s.calls[0].headers.has('x-amplifygen3-session')).toBe(false)
    expect(s.calls[0].credentials).not.toBe('omit')
    expect(localStorage.getItem(JAR_KEY)).toBeNull()
    expect(cookieJar(JAR_KEY)).toBeNull()
  })
})

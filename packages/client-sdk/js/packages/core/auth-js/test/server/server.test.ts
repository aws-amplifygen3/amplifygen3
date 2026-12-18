import { afterAll } from 'vitest'
import { beforeAll } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { type Mock } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import { AuthError } from '../../src/lib/errors'
import { createServerAdmin } from '../../src/server'
import { createServerAuth } from '../../src/server'
import { getSessionCookie } from '../../src/server'
import { AUTH_URL } from '../helpers/mock-auth-server'
import { type FetchCall } from '../helpers/mock-auth-server'
import { FUTURE_EXP } from '../helpers/mock-auth-server'
import { jsonResponse } from '../helpers/mock-auth-server'
import { makeJwt } from '../helpers/mock-auth-server'
import { mockAuthServer } from '../helpers/mock-auth-server'

// The ambient-default-chain signer (defaultChainCredentialsProvider) dynamically imports this;
// mock it so the "omitted -> signs with ambient" test needs no real AWS credentials.
vi.mock('@aws-sdk/credential-providers', () => ({
  fromNodeProviderChain: () => () =>
    Promise.resolve({ accessKeyId: 'AKIA_AMBIENT', secretAccessKey: 'ambient-secret' }),
}))

const SESSION = 'amplifygen3.session_token'
const PUBLISHABLE_KEY = 'pk-test-key'
const SECURE_SESSION = '__Secure-amplifygen3.session_token'

describe('createServerAuth', () => {
  test('requires a baseUrl', () => {
    expect(() => createServerAuth({} as any)).toThrow(
      'createServerAuth requires a baseUrl (or url).'
    )
  })

  test('requires the publishable key', () => {
    expect(() => createServerAuth({ baseUrl: AUTH_URL } as any)).toThrow(
      "createServerAuth requires the branch's publishableKey."
    )
    expect(() => createServerAuth({ baseUrl: AUTH_URL, publishableKey: '' })).toThrow(
      "createServerAuth requires the branch's publishableKey."
    )
  })

  test('sends the publishable key as apikey on both the session read and the token mint', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${SESSION}=abc123`,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { data, error } = await auth.getSession()

    expect(error).toBeNull()
    expect(data.session?.access_token).toBe(token)
    const calls = fetchImpl.mock.calls as FetchCall[]
    const paths = calls.map(([url]) => new URL(String(url)).pathname)
    expect(paths).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/\/get-session$/),
        expect.stringMatching(/\/token$/),
      ])
    )
    for (const [, init] of calls) {
      const headers = new Headers(init.headers as HeadersInit)
      // The key admits the request to the branch; the cookie says which user it is.
      expect(headers.get('apikey')).toBe(PUBLISHABLE_KEY)
      expect(headers.get('cookie')).toBe(`${SESSION}=abc123`)
      // Acting as the user, not as service_role: never SigV4-signed.
      expect(headers.get('authorization') ?? '').not.toMatch(/^AWS4-HMAC-SHA256/)
    }
  })

  test('forwards a raw Cookie header string on every auth request', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${SESSION}=abc123`,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { data, error } = await auth.getSession()

    expect(error).toBeNull()
    expect(data.session?.access_token).toBe(token)
    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const headers = new Headers(init.headers as HeadersInit)
    expect(headers.get('cookie')).toBe(`${SESSION}=abc123`)
  })

  test('forwards cookies from a Next.js-style cookies() jar (only session names)', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })
    const jar = {
      get: (name: string) =>
        name === SESSION ? { value: 'from-jar' } : name === 'other' ? { value: 'x' } : undefined,
    }

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: jar,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await auth.getSession()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const cookie = new Headers(init.headers as HeadersInit).get('cookie')
    expect(cookie).toBe(`${SESSION}=from-jar`)
    expect(cookie).not.toContain('other')
  })

  test('forwards only the session cookie from an incoming Request headers source', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })
    const request = new Request('https://app.example/page', {
      headers: { cookie: `${SESSION}=req-cookie; theme=dark` },
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      headers: request,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await auth.getSession()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const cookie = new Headers(init.headers as HeadersInit).get('cookie')
    // Unrelated cookies must not be forwarded to the auth origin.
    expect(cookie).toBe(`${SESSION}=req-cookie`)
    expect(cookie).not.toContain('theme')
  })

  test('scopes a raw Cookie header string to the session cookie name', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${SESSION}=abc123; theme=dark; csrf=secret`,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await auth.getSession()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const cookie = new Headers(init.headers as HeadersInit).get('cookie')
    expect(cookie).toBe(`${SESSION}=abc123`)
    expect(cookie).not.toContain('theme')
    expect(cookie).not.toContain('csrf')
  })

  test('scopes a Headers source to the session cookie name', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })
    const headers = new Headers({ cookie: `${SESSION}=hdr; analytics=1` })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: headers,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await auth.getSession()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const cookie = new Headers(init.headers as HeadersInit).get('cookie')
    expect(cookie).toBe(`${SESSION}=hdr`)
    expect(cookie).not.toContain('analytics')
  })

  test('scopes a plain record to session cookie names, not forwarding unrelated cookies', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: { [SESSION]: 'rec', theme: 'dark', csrf: 'secret' },
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await auth.getSession()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const cookie = new Headers(init.headers as HeadersInit).get('cookie')
    expect(cookie).toBe(`${SESSION}=rec`)
    // Unrelated cookies must never reach the auth endpoint.
    expect(cookie).not.toContain('theme')
    expect(cookie).not.toContain('csrf')
  })

  test('falls through to the headers Cookie when the jar has no session cookie', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })
    // An empty jar plus a headers source: the jar yields nothing, so the
    // headers Cookie must still be forwarded rather than silently dropped.
    const emptyJar = { get: (_name: string) => undefined }

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: emptyJar,
      headers: { cookie: `${SESSION}=from-headers` },
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await auth.getSession()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(new Headers(init.headers as HeadersInit).get('cookie')).toBe(`${SESSION}=from-headers`)
  })

  test('falls through to the headers Cookie when a plain record has no session cookie', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: { theme: 'dark' },
      headers: { cookie: `${SESSION}=from-headers` },
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await auth.getSession()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(new Headers(init.headers as HeadersInit).get('cookie')).toBe(`${SESSION}=from-headers`)
  })

  test('returns a null session when no cookie is present', async () => {
    // No cookie forwarded → get-session finds no session → normal signed-out state, not an error.
    const fetchImpl = mockAuthServer({
      '/get-session': () => jsonResponse(null),
      '/token': () => jsonResponse({}, 401),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { data, error } = await auth.getSession()

    expect(data.session).toBeNull()
    expect(error).toBeNull()
  })

  test('getSession reports a refused publishable key as an error, not a signed-out session', async () => {
    // A deployed backend answers every /auth/* request carrying a wrong key with a 401.
    const fetchImpl = mockAuthServer({
      '/get-session': () => jsonResponse({ message: 'invalid apikey' }, 401),
      '/token': () => jsonResponse({}, 401),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: 'pk-wrong-key',
      cookies: `${SESSION}=abc`,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { data, error } = await auth.getSession()

    expect(data.session).toBeNull()
    expect(error?.status).toBe(401)
  })

  test('getUser reads /get-session with the forwarded cookie', async () => {
    const fetchImpl = mockAuthServer({
      '/get-session': () => jsonResponse({ user: { id: 'u1', email: 'a@example.com' } }),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${SESSION}=abc`,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { data } = await auth.getUser()

    expect(data.user?.id).toBe('u1')
    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(new Headers(init.headers as HeadersInit).get('cookie')).toBe(`${SESSION}=abc`)
  })

  test('OAuth/magic-link callback close-out: getSession mints the JWT from the auth-server-set cookie, no app-side exchange', async () => {
    // After the AUTH SERVER completes the OAuth / magic-link callback it SETS the
    // amplifygen3.session_token cookie and redirects to the app, so the browser lands
    // already-authenticated. On the next server render the app forwards that cookie
    // and getSession mints the JWT via GET /auth/token — there is no app-side
    // exchangeCodeForSession and no cookie write-back (the @supabase/ssr `setAll`
    // step is N/A for the backend). This pins that read-only close-out.
    const token = makeJwt({ sub: 'callback-user', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({
      '/get-session': () => jsonResponse({ session: { id: 's-1' }, user: { id: 'callback-user' } }),
      '/token': () => jsonResponse({ token }),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      // The cookie the auth server set on its callback redirect (the app only reads it).
      cookies: `${SESSION}=post-callback-session`,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { data, error } = await auth.getSession()

    expect(error).toBeNull()
    expect(data.session?.access_token).toBe(token)
    // getSession confirmed the session (GET /auth/get-session) and minted the JWT from it
    // (GET /auth/token), forwarding the callback cookie on both.
    const calls = fetchImpl.mock.calls as FetchCall[]
    expect(calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/auth/get-session',
      '/auth/token',
    ])
    for (const [, init] of calls) {
      expect(new Headers(init.headers as HeadersInit).get('cookie')).toBe(
        `${SESSION}=post-callback-session`
      )
    }
  })
  test('forwards every copy of a session cookie a raw header repeats', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${SECURE_SESSION}=tossed; theme=dark; ${SECURE_SESSION}=mine`,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await auth.getSession()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    // The backend refuses a session it cannot tell apart, so neither copy is chosen here.
    expect(new Headers(init.headers as HeadersInit).get('cookie')).toBe(
      `${SECURE_SESSION}=tossed; ${SECURE_SESSION}=mine`
    )
  })

  // Next.js refuses a Date.now() read while it prerenders, which ends at the request's first fetch.
  const expiringJar = Buffer.from(
    JSON.stringify({ [SESSION]: { value: 't1.sig', expires: Date.now() + 600_000 } })
  ).toString('base64url')
  const expiredJar = Buffer.from(
    JSON.stringify({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
  ).toString('base64url')
  describe.each([
    ['a backend session cookie', { [SESSION]: 'abc123' }],
    ['no cookies', {}],
    [
      'an expiring sessionStore: cookie jar',
      { '__Host-backend-backend-auth-token.session': expiringJar },
    ],
    [
      'a live jar with an expiring companion cookie',
      {
        '__Host-backend-backend-auth-token.session': Buffer.from(
          JSON.stringify({
            [SESSION]: { value: 't1.sig' },
            dont_remember: { value: 'true', expires: Date.now() + 600_000 },
          })
        ).toString('base64url'),
      },
    ],
    [
      'an expired jar and a backend session cookie',
      { '__Host-backend-backend-auth-token.session': expiredJar, [SESSION]: 'abc123' },
    ],
    [
      'an expired jar before a live jar',
      {
        '__Host-backend-backend-auth-token.session': expiredJar,
        '__Host-backend-auth-token.session': expiringJar,
      },
    ],
    [
      'expiring jars under both storage keys',
      {
        '__Host-backend-backend-auth-token.session': expiringJar,
        '__Host-backend-auth-token.session': expiringJar,
      },
    ],
  ])('reads no clock before its first request, with %s', (_, cookies: Record<string, string>) => {
    test.each(['getSession', 'getUser'] as const)('%s', async (method) => {
      const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
      const server = mockAuthServer({
        '/token': () => jsonResponse({ token }),
        '/get-session': () => jsonResponse({ session: { id: 's1' }, user: { id: 'u1' } }),
      })
      let fetched = false
      const fetchImpl = vi.fn((input: unknown, init?: RequestInit) => {
        fetched = true
        return server(input, init)
      })
      const realNow = Date.now.bind(Date)
      const now = vi.spyOn(Date, 'now').mockImplementation(() => {
        if (!fetched) throw new Error('Date.now() read before the first request')
        return realNow()
      })
      try {
        const auth = createServerAuth({
          baseUrl: AUTH_URL,
          publishableKey: PUBLISHABLE_KEY,
          cookies: {
            get: (name: string) => (name in cookies ? { value: cookies[name] } : undefined),
          },
          fetch: fetchImpl as unknown as typeof fetch,
        })
        const { error } = await auth[method]()
        expect(error).toBeNull()
        expect(fetchImpl).toHaveBeenCalled()
      } finally {
        now.mockRestore()
      }
    })
  })
})

describe('getSessionCookie', () => {
  test('extracts the plain cookie from a header string', () => {
    expect(getSessionCookie(`${SESSION}=abc; theme=dark`)).toBe('abc')
  })

  test('prefers the host-locked __Host- variant over every other name', () => {
    const HOST = '__Host-amplifygen3.session_token'
    expect(getSessionCookie(`${SECURE_SESSION}=secure; ${HOST}=host`)).toBe('host')
    expect(getSessionCookie(`${SESSION}=plain; ${HOST}=host`)).toBe('host')
  })

  test('reads no session cookie when the deciding name repeats, as the backend does', () => {
    expect(getSessionCookie(`${SECURE_SESSION}=old; ${SECURE_SESSION}=new`)).toBeNull()
    expect(getSessionCookie(`${SECURE_SESSION}=a; ${SESSION}=b; ${SESSION}=c`)).toBe('a')
    // An emptied copy (a kept expiry) is not a session and does not repeat one.
    expect(getSessionCookie(`${SECURE_SESSION}=; ${SECURE_SESSION}=live`)).toBe('live')
  })

  test('extracts the __Secure- variant and prefers it over the plain one', () => {
    expect(getSessionCookie(`${SESSION}=plain; ${SECURE_SESSION}=secure`)).toBe('secure')
  })

  test('reads from a Request', () => {
    const request = new Request('https://app.example/', {
      headers: { cookie: `${SESSION}=from-req` },
    })
    expect(getSessionCookie(request)).toBe('from-req')
  })

  test('reads from a plain record', () => {
    expect(getSessionCookie({ [SESSION]: 'rec' })).toBe('rec')
  })

  test('returns null when no session cookie is present', () => {
    expect(getSessionCookie('theme=dark')).toBeNull()
    expect(getSessionCookie('')).toBeNull()
  })
})

describe('createServerAdmin', () => {
  const KEY = 'test-service-role-key'

  // These tests SIGN, and the placeholder AUTH_URL host carries no AWS region label, so give the
  // suite the ambient region a real Node server has (a CI box has none, and signing refuses to
  // guess one). Host-derived resolution has its own tests in signed-transport.test.ts.
  const savedRegion = process.env['AWS_REGION']
  beforeAll(() => {
    process.env['AWS_REGION'] = 'us-east-1'
  })
  afterAll(() => {
    if (savedRegion === undefined) delete process.env['AWS_REGION']
    else process.env['AWS_REGION'] = savedRegion
  })

  /** Routes by pathname (ignoring query), so GET routes with `?id=` still match. */
  function mockAdmin(routes: Record<string, () => Response>): Mock {
    return vi.fn(async (url: unknown) => {
      const path = String(url).split('?')[0]
      const match = Object.keys(routes).find((suffix) => path.endsWith(suffix))
      if (!match) {
        throw new Error(`unexpected request to ${String(url)}`)
      }
      return routes[match]()
    })
  }

  // The CRUD/transport tests assert routing, not signing, so they pass a stub
  // awsCredentialsProvider (signs with fake creds, no AWS needed); signing behavior + the
  // local placeholder signer have their own tests below.
  const make = (fetchImpl: Mock) =>
    createServerAdmin({
      baseUrl: AUTH_URL,
      awsCredentialsProvider: () =>
        Promise.resolve({ accessKeyId: 'AKIA_TEST', secretAccessKey: 'secret' }),
      fetch: fetchImpl as unknown as typeof fetch,
    })

  test('requires a baseUrl, and no key on either a deployed or a local backend', () => {
    expect(() => createServerAdmin({} as any)).toThrow(
      'createServerAdmin requires a baseUrl (or url).'
    )
    // The signature grants service_role, so no key is needed, deployed or local.
    expect(() => createServerAdmin({ baseUrl: AUTH_URL })).not.toThrow()
    expect(() => createServerAdmin({ baseUrl: 'http://127.0.0.1:5431/auth' })).not.toThrow()
  })

  test('refuses the removed secretKey by name, deployed or local', () => {
    for (const baseUrl of [AUTH_URL, 'http://127.0.0.1:5431/auth']) {
      // An options object spread from a config with the key unset is not a removed-key caller.
      expect(() => createServerAdmin({ baseUrl, secretKey: undefined } as any)).not.toThrow()
      expect(() => createServerAdmin({ baseUrl, secretKey: KEY } as any)).toThrow(
        /`secretKey` was removed/
      )
      expect(() => createServerAdmin({ baseUrl, secretKey: 'hsk_v1.local' } as any)).toThrow(
        /`secretKey` was removed/
      )
    }
  })

  test('a keyless admin against a deployed backend signs and sends no apikey', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [], total: 0 }),
    })
    const admin = createServerAdmin({
      baseUrl: AUTH_URL,
      awsCredentialsProvider: () =>
        Promise.resolve({ accessKeyId: 'AKIA_TEST', secretAccessKey: 'secret' }),
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { error } = await admin.listUsers()
    expect(error).toBeNull()
    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const sent = new Headers(init.headers as HeadersInit)
    expect(sent.get('apikey')).toBeNull()
    expect(sent.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 .*\/amplifygen3\/aws4_request/)
  })

  test('rejects a plaintext http:// baseUrl to a non-loopback host', () => {
    expect(() => createServerAdmin({ baseUrl: 'http://backend.example.com/auth' })).toThrow(
      /Invalid baseUrl: plaintext http:\/\/ to non-loopback host backend\.example\.com/
    )
    expect(() => createServerAdmin({ baseUrl: 'http://127.0.0.1:5431/auth' })).not.toThrow()
  })

  test('createUser posts to /admin/create-user, signed and with no apikey', async () => {
    const fetchImpl = mockAdmin({
      '/admin/create-user': () =>
        jsonResponse({ user: { id: 'u1', email: 'a@example.com', role: 'user' } }),
    })
    const { data, error } = await make(fetchImpl).createUser({
      email: 'a@example.com',
      password: 'pw-12345678',
      name: 'Ada',
      role: 'user',
    })
    expect(error).toBeNull()
    expect(data.user?.id).toBe('u1')
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(String(url)).toBe(`${AUTH_URL}/admin/create-user`)
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers as HeadersInit).get('apikey')).toBeNull()
    expect(JSON.parse(init.body)).toEqual({
      email: 'a@example.com',
      password: 'pw-12345678',
      name: 'Ada',
      role: 'user',
    })
  })

  test('listUsers issues a GET and returns users + total', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [{ id: 'u1' }, { id: 'u2' }], total: 2 }),
    })
    const { data, error } = await make(fetchImpl).listUsers({ limit: 5 })
    expect(error).toBeNull()
    expect(data.total).toBe(2)
    expect(data.users.map((u) => u.id)).toEqual(['u1', 'u2'])
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(String(url)).toBe(`${AUTH_URL}/admin/list-users?limit=5`)
    expect(init.method).toBe('GET')
  })

  test('listUsers sends a search and a sort as the route query parameters', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [{ id: 'u1' }], total: 1 }),
    })
    const { data, error } = await make(fetchImpl).listUsers({
      limit: 10,
      offset: 0,
      search: { field: 'email', value: 'ada+1@example.com', operator: 'starts_with' },
      sortBy: 'createdAt',
      sortDirection: 'desc',
    })
    expect(error).toBeNull()
    expect(data.total).toBe(1)
    const url = new URL(String((fetchImpl.mock.calls[0] as FetchCall)[0]))
    expect(url.pathname).toMatch(/\/admin\/list-users$/)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: '10',
      offset: '0',
      searchField: 'email',
      // encoded, so the `+` reaches the server as a plus and not a space
      searchValue: 'ada+1@example.com',
      searchOperator: 'starts_with',
      sortBy: 'createdAt',
      sortDirection: 'desc',
    })
  })

  test('listUsers leaves out the search and sort it was not given', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [], total: 0 }),
    })
    await make(fetchImpl).listUsers({ search: { field: 'name', value: 'Ada' } })
    await make(fetchImpl).listUsers()
    expect(String((fetchImpl.mock.calls[0] as FetchCall)[0])).toBe(
      `${AUTH_URL}/admin/list-users?searchField=name&searchValue=Ada`
    )
    expect(String((fetchImpl.mock.calls[1] as FetchCall)[0])).toBe(`${AUTH_URL}/admin/list-users`)
  })

  test('listUsers returns a 400 for bad search input as an error, not a throw', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () =>
        jsonResponse({ error: 'searchField must be one of email, name' }, 400),
    })
    const { data, error } = await make(fetchImpl).listUsers({
      search: { field: 'password' as 'email', value: 'x' },
    })
    expect(data).toEqual({ users: [], total: 0 })
    expect(error?.status).toBe(400)
    expect(error?.message).toMatch(/searchField must be one of email, name/)
  })

  test('getUser issues a GET with the id query', async () => {
    const fetchImpl = mockAdmin({
      '/admin/get-user': () => jsonResponse({ user: { id: 'u1', email: 'a@example.com' } }),
    })
    const { data, error } = await make(fetchImpl).getUser({ id: 'u1' })
    expect(error).toBeNull()
    expect(data.user?.email).toBe('a@example.com')
    expect(String((fetchImpl.mock.calls[0] as FetchCall)[0])).toBe(
      `${AUTH_URL}/admin/get-user?id=u1`
    )
  })

  test('updateUser posts userId + data', async () => {
    const fetchImpl = mockAdmin({
      '/admin/update-user': () => jsonResponse({ user: { id: 'u1', name: 'Renamed' } }),
    })
    const { data, error } = await make(fetchImpl).updateUser({
      userId: 'u1',
      data: { name: 'Renamed' },
    })
    expect(error).toBeNull()
    expect(data.user?.name).toBe('Renamed')
    expect(JSON.parse((fetchImpl.mock.calls[0] as FetchCall)[1].body)).toEqual({
      userId: 'u1',
      data: { name: 'Renamed' },
    })
  })

  test('deleteUser posts to /admin/remove-user and reports success', async () => {
    const fetchImpl = mockAdmin({
      '/admin/remove-user': () => jsonResponse({ success: true }),
    })
    const { data, error } = await make(fetchImpl).deleteUser({ userId: 'u1' })
    expect(error).toBeNull()
    expect(data.success).toBe(true)
    expect(String((fetchImpl.mock.calls[0] as FetchCall)[0])).toBe(`${AUTH_URL}/admin/remove-user`)
  })

  test('deleteUser refused because rows still reference the user returns the 409 with its code', async () => {
    const message =
      'The user was not deleted: rows in public.notes still reference it (foreign key notes_owner_id_fkey). ' +
      'Delete or reassign those rows, or declare the foreign key with on delete cascade or on delete set null, ' +
      'then delete the user again.'
    const fetchImpl = mockAdmin({
      '/admin/remove-user': () => jsonResponse({ code: 'USER_HAS_DEPENDENT_ROWS', error: message }, 409),
    })
    const { data, error } = await make(fetchImpl).deleteUser({ userId: 'u1' })
    expect(data.success).toBe(false)
    expect(error?.status).toBe(409)
    expect(error?.code).toBe('USER_HAS_DEPENDENT_ROWS')
    expect(error?.message).toBe(message)
  })

  test('setUserPassword posts userId + newPassword to /admin/set-user-password', async () => {
    const fetchImpl = mockAdmin({
      '/admin/set-user-password': () => jsonResponse({ success: true }),
    })
    const { data, error } = await make(fetchImpl).setUserPassword({
      userId: 'u1',
      newPassword: 'NewPassword1!',
    })
    expect(error).toBeNull()
    expect(data.success).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    // The plugin's own path, which the route shadows -- not `/admin/set-password`.
    expect(String(url)).toBe(`${AUTH_URL}/admin/set-user-password`)
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers as HeadersInit).get('apikey')).toBeNull()
    // Exactly these two keys: nothing else from the params object rides along into the body.
    expect(JSON.parse(init.body)).toEqual({ userId: 'u1', newPassword: 'NewPassword1!' })
  })

  test('setUserPassword reports a policy rejection as an error with success false', async () => {
    // The backend enforces the length policy, so the SDK's job is to surface the 400 as an
    // `error` -- and NOT to claim success, which a caller would read as "password changed".
    const fetchImpl = mockAdmin({
      '/admin/set-user-password': () =>
        jsonResponse({ error: 'password must be at least 8 characters' }, 400),
    })
    const { data, error } = await make(fetchImpl).setUserPassword({
      userId: 'u1',
      newPassword: 'short',
    })
    expect(data.success).toBe(false)
    expect(error).toBeInstanceOf(AuthError)
    expect(error?.status).toBe(400)
    expect(error?.message).toMatch(/at least 8 characters/)
  })

  test('listSessions issues a GET and returns sessions + total', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-sessions': () =>
        jsonResponse({ sessions: [{ id: 's1', token: 't1', userId: 'u1' }], total: 1 }),
    })
    const { data, error } = await make(fetchImpl).listSessions({ limit: 10, offset: 5 })
    expect(error).toBeNull()
    expect(data.total).toBe(1)
    expect(data.sessions.map((s) => s.id)).toEqual(['s1'])
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(String(url)).toBe(`${AUTH_URL}/admin/list-sessions?limit=10&offset=5`)
    expect(init.method).toBe('GET')
    expect(new Headers(init.headers as HeadersInit).get('apikey')).toBeNull()
  })

  test('listUserSessions issues a GET with the userId query', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-user-sessions': () =>
        jsonResponse({ sessions: [{ id: 's1', token: 't1', userId: 'u1' }] }),
    })
    const { data, error } = await make(fetchImpl).listUserSessions({ userId: 'u1' })
    expect(error).toBeNull()
    expect(data.sessions.map((s) => s.token)).toEqual(['t1'])
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(String(url)).toBe(`${AUTH_URL}/admin/list-user-sessions?userId=u1`)
    expect(init.method).toBe('GET')
  })

  test('listUserSessions sends limit and offset only when given', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-user-sessions': () => jsonResponse({ sessions: [], total: 0 }),
    })
    const admin = make(fetchImpl)
    await admin.listUserSessions({ userId: 'u1', limit: 2 })
    await admin.listUserSessions({ userId: 'u1', offset: 3 })
    // 0 is a valid page bound, so it is sent rather than dropped as falsy.
    await admin.listUserSessions({ userId: 'u1', limit: 0, offset: 0 })
    await admin.listUserSessions({ userId: 'u1', limit: undefined, offset: undefined })
    expect(fetchImpl.mock.calls.map((call) => String((call as FetchCall)[0]))).toEqual([
      `${AUTH_URL}/admin/list-user-sessions?userId=u1&limit=2`,
      `${AUTH_URL}/admin/list-user-sessions?userId=u1&offset=3`,
      `${AUTH_URL}/admin/list-user-sessions?userId=u1&limit=0&offset=0`,
      `${AUTH_URL}/admin/list-user-sessions?userId=u1`,
    ])
  })

  test('listUserSessions passes the total through when the server sends it', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-user-sessions': () =>
        jsonResponse({
          sessions: [
            { id: 's3', token: 't3', userId: 'u1' },
            { id: 's4', token: 't4', userId: 'u1' },
          ],
          total: 5,
        }),
    })
    const { data, error } = await make(fetchImpl).listUserSessions({
      userId: 'u1',
      limit: 2,
      offset: 2,
    })
    expect(error).toBeNull()
    expect(data.sessions.map((s) => s.id)).toEqual(['s3', 's4'])
    expect(data.total).toBe(5)
  })

  // An auth server that predates paging answers `{ sessions }` alone (and ignores limit/offset).
  test('listUserSessions leaves total out when the server sends no number', async () => {
    for (const body of [
      { sessions: [{ id: 's1', token: 't1', userId: 'u1' }] },
      { sessions: [{ id: 's1', token: 't1', userId: 'u1' }], total: null },
      { sessions: [{ id: 's1', token: 't1', userId: 'u1' }], total: '1' },
    ]) {
      const fetchImpl = mockAdmin({ '/admin/list-user-sessions': () => jsonResponse(body) })
      const { data, error } = await make(fetchImpl).listUserSessions({ userId: 'u1', limit: 1 })
      expect(error).toBeNull()
      // Strict: a `total: undefined` key would fail it, as a made-up count would.
      expect(data).toStrictEqual({ sessions: [{ id: 's1', token: 't1', userId: 'u1' }] })
    }
  })

  test('listUserSessions returns a 400 for a bad limit or offset as an error, not a throw', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-user-sessions': () =>
        jsonResponse(
          { error: 'limit must be an integer from 0 to 1000, offset an integer from 0 to 1000000' },
          400
        ),
    })
    const { data, error } = await make(fetchImpl).listUserSessions({ userId: 'u1', limit: 5000 })
    // Sent as given: the server owns the bounds, as for listSessions.
    expect(String((fetchImpl.mock.calls[0] as FetchCall)[0])).toBe(
      `${AUTH_URL}/admin/list-user-sessions?userId=u1&limit=5000`
    )
    expect(data).toEqual({ sessions: [] })
    expect(error).toBeInstanceOf(AuthError)
    expect(error?.status).toBe(400)
    expect(error?.message).toMatch(/limit must be an integer from 0 to 1000/)
  })

  test('revokeUserSessions posts userId and reports success', async () => {
    const fetchImpl = mockAdmin({
      '/admin/revoke-user-sessions': () => jsonResponse({ success: true }),
    })
    const { data, error } = await make(fetchImpl).revokeUserSessions({ userId: 'u1' })
    expect(error).toBeNull()
    expect(data.success).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(String(url)).toBe(`${AUTH_URL}/admin/revoke-user-sessions`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ userId: 'u1' })
  })

  test('banUser posts userId + reason as banReason to /admin/ban-user and returns the user', async () => {
    const fetchImpl = mockAdmin({
      '/admin/ban-user': () =>
        jsonResponse({ user: { id: 'u1', banned: true, banReason: 'abuse' } }),
    })
    const { data, error } = await make(fetchImpl).banUser({ userId: 'u1', reason: 'abuse' })
    expect(error).toBeNull()
    expect(data.user?.banned).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(String(url)).toBe(`${AUTH_URL}/admin/ban-user`)
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers as HeadersInit).get('apikey')).toBeNull()
    expect(JSON.parse(init.body)).toEqual({ userId: 'u1', banReason: 'abuse' })
  })

  test('banUser without a reason sends only the userId', async () => {
    const fetchImpl = mockAdmin({
      '/admin/ban-user': () => jsonResponse({ user: { id: 'u1', banned: true, banReason: null } }),
    })
    await make(fetchImpl).banUser({ userId: 'u1' })
    expect(JSON.parse((fetchImpl.mock.calls[0] as FetchCall)[1].body)).toEqual({ userId: 'u1' })
  })

  test('banUser reports an unknown user as an error with a null user', async () => {
    const fetchImpl = mockAdmin({
      '/admin/ban-user': () => jsonResponse({ error: 'user not found' }, 404),
    })
    const { data, error } = await make(fetchImpl).banUser({ userId: 'missing' })
    expect(data.user).toBeNull()
    expect(error).toBeInstanceOf(AuthError)
    expect(error?.status).toBe(404)
  })

  test("an admin error carries the response's x-request-id as error.requestId", async () => {
    const fetchImpl = mockAdmin({
      '/admin/ban-user': () =>
        new Response(JSON.stringify({ error: 'user not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json', 'x-request-id': 'req-admin-404' },
        }),
    })
    const { error } = await make(fetchImpl).banUser({ userId: 'missing' })
    expect(error?.requestId).toBe('req-admin-404')
    expect(error?.message).toBe('user not found')
  })

  test('unbanUser posts userId to /admin/unban-user and returns the user', async () => {
    const fetchImpl = mockAdmin({
      '/admin/unban-user': () =>
        jsonResponse({ user: { id: 'u1', banned: false, banReason: null } }),
    })
    const { data, error } = await make(fetchImpl).unbanUser({ userId: 'u1' })
    expect(error).toBeNull()
    expect(data.user?.banned).toBe(false)
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(String(url)).toBe(`${AUTH_URL}/admin/unban-user`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ userId: 'u1' })
  })

  test('unbanUser reports an unknown user as an error with a null user', async () => {
    const fetchImpl = mockAdmin({
      '/admin/unban-user': () => jsonResponse({ error: 'user not found' }, 404),
    })
    const { data, error } = await make(fetchImpl).unbanUser({ userId: 'missing' })
    expect(data.user).toBeNull()
    expect(error).toBeInstanceOf(AuthError)
    expect(error?.status).toBe(404)
  })

  test('banUser and unbanUser rethrow a programming error instead of folding it into { error }', async () => {
    // Only an AuthError is a result; anything else is a bug in the caller, and must surface.
    const admin = make(mockAdmin({}))
    const broken = {
      get userId(): string {
        throw new TypeError('userId getter failed')
      },
    }
    await expect(admin.banUser(broken)).rejects.toThrow(TypeError)
    await expect(admin.unbanUser(broken)).rejects.toThrow(TypeError)
  })

  test('revokeSession posts the token and reports success', async () => {
    const fetchImpl = mockAdmin({
      '/admin/revoke-session': () => jsonResponse({ success: true }),
    })
    const { data, error } = await make(fetchImpl).revokeSession({ token: 't1' })
    expect(error).toBeNull()
    expect(data.success).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(String(url)).toBe(`${AUTH_URL}/admin/revoke-session`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ token: 't1' })
  })

  test('a session-method 404 (unknown user) surfaces as an error, not a throw', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-user-sessions': () => jsonResponse({ error: 'user not found' }, 404),
    })
    const { data, error } = await make(fetchImpl).listUserSessions({ userId: 'nope' })
    expect(data.sessions).toEqual([])
    expect(error).toBeInstanceOf(AuthError)
    expect(error?.status).toBe(404)
  })

  test('a 401 (missing/invalid service key) surfaces as an error, not a throw', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ error: 'service role required' }, 401),
    })
    const { data, error } = await make(fetchImpl).listUsers()
    expect(data.users).toEqual([])
    expect(error).toBeInstanceOf(AuthError)
    expect(error?.status).toBe(401)
  })

  test('SigV4-signs the request when an awsCredentialsProvider is supplied', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [], total: 0 }),
    })
    const admin = createServerAdmin({
      baseUrl: AUTH_URL,
      awsCredentialsProvider: () =>
        Promise.resolve({ accessKeyId: 'AKIA_TEST', secretAccessKey: 'secret' }),
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { error } = await admin.listUsers()
    expect(error).toBeNull()

    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const sent = new Headers(init.headers as HeadersInit)
    expect(sent.get('authorization')).toContain('Credential=AKIA_TEST/')
    // SigV4 headers are applied: the request is signed as the `amplifygen3` service.
    expect(sent.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 .*\/amplifygen3\/aws4_request/)
    expect(sent.get('x-amz-date')).toBeTruthy()
    expect(sent.get('x-amz-content-sha256')).toBeTruthy()
  })

  test('`region` pins the signing region over the host label and the ambient one', async () => {
    // The suite's ambient region is us-east-1 and the host names ap-south-1; `region` wins.
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [], total: 0 }),
    })
    const admin = createServerAdmin({
      baseUrl: 'https://b.ap-south-1.cell1.example.com/auth',
      awsCredentialsProvider: () =>
        Promise.resolve({ accessKeyId: 'AKIA_TEST', secretAccessKey: 'secret' }),
      region: 'eu-west-1',
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { error } = await admin.listUsers()
    expect(error).toBeNull()
    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const sent = new Headers(init.headers as HeadersInit)
    expect(sent.get('authorization')).toMatch(
      /Credential=AKIA_TEST\/\d{8}\/eu-west-1\/amplifygen3\/aws4_request/
    )
  })

  test('a deployed backend with no provider SIGNS with the ambient default chain', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [], total: 0 }),
    })
    const admin = createServerAdmin({
      baseUrl: AUTH_URL,
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { error } = await admin.listUsers()
    expect(error).toBeNull()
    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    const sent = new Headers(init.headers as HeadersInit)
    expect(sent.get('apikey')).toBeNull()
    expect(sent.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 .*\/amplifygen3\/aws4_request/)
  })

  test('a loopback baseUrl signs with the placeholder credentials — no AWS credentials needed', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [], total: 0 }),
    })
    // A local gateway checks only that the request is signed, so local mode (keyed off the URL)
    // signs with fixed placeholder credentials in a fixed region, never the ambient chain -- even
    // when a provider is passed, so the same code runs against a local and a deployed backend.
    for (const awsCredentialsProvider of [
      undefined,
      () => Promise.reject(new Error('must not be called locally')),
    ]) {
      const admin = createServerAdmin({
        baseUrl: 'http://localhost:5431/auth',
        awsCredentialsProvider,
        fetch: fetchImpl as unknown as typeof fetch,
      })
      const { error } = await admin.listUsers()
      expect(error).toBeNull()
      const [, init] = fetchImpl.mock.calls.at(-1) as FetchCall
      const sent = new Headers(init.headers as HeadersInit)
      expect(sent.get('apikey')).toBeNull()
      expect(sent.get('authorization')).toMatch(
        /^AWS4-HMAC-SHA256 Credential=LOCALDEVPLACEHOLDER\/\d{8}\/us-east-1\/amplifygen3\/aws4_request/
      )
    }
  })

  test('a credential/signing failure surfaces as an error result, not a raw throw', async () => {
    const fetchImpl = mockAdmin({
      '/admin/list-users': () => jsonResponse({ users: [], total: 0 }),
    })
    // A non-local key with a provider that cannot resolve credentials (e.g. no ambient creds on
    // a deployed host). The signer throws a plain Error; the admin surface must re-shape it into
    // the `{ data, error }` contract, not let a raw exception escape.
    const admin = createServerAdmin({
      baseUrl: AUTH_URL,
      awsCredentialsProvider: () => Promise.reject(new Error('no ambient credentials')),
      fetch: fetchImpl as unknown as typeof fetch,
    })
    const { data, error } = await admin.listUsers()
    expect(error).toBeInstanceOf(AuthError)
    expect(error?.code).toBe('signing_failed')
    expect(data.users).toEqual([])
    // The request was never sent (signing failed first).
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  describe('which signed baseUrl paths are sent: the root, nothing else', () => {
    // A proxy path: the proxy strips the prefix and sends
    // the backend's own host, so the signature, made over this host and path, no longer matches
    // what the backend receives.
    const PROXY_AUTH_URL = 'https://app.example.com/api/backend/auth'
    const stubProvider = () =>
      Promise.resolve({ accessKeyId: 'AKIA_TEST', secretAccessKey: 'secret' })
    /** Answers every admin route the way the backend answers a signature made for another URL. */
    const refusingBackend = () =>
      mockAdmin({
        '/create-user': () =>
          jsonResponse({ message: 'The request signature is not valid for this backend.' }, 401),
      })

    test('constructs, and an admin call returns the cause as an error without sending', async () => {
      const fetchImpl = refusingBackend()
      const admin = createServerAdmin({
        baseUrl: PROXY_AUTH_URL,
        awsCredentialsProvider: stubProvider,
        fetch: fetchImpl as unknown as typeof fetch,
      })
      const { data, error } = await admin.createUser({ email: 'a@example.com', name: 'Ada' })
      expect(data.user).toBeNull()
      expect(error).toBeInstanceOf(AuthError)
      expect(error?.status).toBeUndefined()
      expect(error?.code).toBe('unsignable_base_url')
      expect(error?.message).toContain('/api/backend/auth')
      expect(error?.message).toMatch(/signature covers the host and path/)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('a baseUrl without /auth is refused the same way', async () => {
      const fetchImpl = refusingBackend()
      const admin = createServerAdmin({
        baseUrl: 'https://backend.example.com',
        awsCredentialsProvider: stubProvider,
        fetch: fetchImpl as unknown as typeof fetch,
      })
      const { error } = await admin.createUser({ email: 'a@example.com', name: 'Ada' })
      expect(error?.code).toBe('unsignable_base_url')
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    test('a repeated or trailing slash before /auth is the root, and is sent as /auth', async () => {
      for (const baseUrl of [
        'https://backend.example.com//auth',
        'https://backend.example.com/auth/',
      ]) {
        const fetchImpl = mockAdmin({
          '/admin/create-user': () => jsonResponse({ user: { id: 'u1' } }),
        })
        const admin = createServerAdmin({
          baseUrl,
          awsCredentialsProvider: stubProvider,
          fetch: fetchImpl as unknown as typeof fetch,
        })
        const { error } = await admin.createUser({ email: 'a@example.com', name: 'Ada' })
        expect(error).toBeNull()
        const [url] = fetchImpl.mock.calls[0] as FetchCall
        expect(String(url)).toBe('https://backend.example.com/auth/admin/create-user')
      }
    })

    test('a local backend behind a path prefix still signs and sends', async () => {
      // A local gateway checks only that a request is signed, so a local dev proxy may add a path.
      const fetchImpl = mockAdmin({
        '/admin/create-user': () => jsonResponse({ user: { id: 'u1' } }),
      })
      const admin = createServerAdmin({
        baseUrl: 'http://127.0.0.1:3000/api/auth',
        fetch: fetchImpl as unknown as typeof fetch,
      })
      const { error } = await admin.createUser({ email: 'a@example.com', name: 'Ada' })
      expect(error).toBeNull()
      const [url] = fetchImpl.mock.calls[0] as FetchCall
      expect(String(url)).toBe('http://127.0.0.1:3000/api/auth/admin/create-user')
    })
  })
})

describe('the sessionStore: cookie session', () => {
  // AUTH_URL's host is backend.example.com, so createClient's default storage key is this one.
  const COOKIE = '__Host-backend-backend-auth-token.session'
  const jarCookie = (entries: Record<string, { value: string; expires?: number }>) =>
    Buffer.from(JSON.stringify(entries)).toString('base64url')
  const LIVE_JAR = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() + 600_000 } })

  /** A fake auth server that records each request's headers and answers by path. */
  function backend(routes: Record<string, (headers: Headers) => Response>) {
    const calls: { path: string; headers: Headers }[] = []
    const fetchImpl = vi.fn(async (url: unknown, init: RequestInit = {}) => {
      const path = String(url).split('?')[0].slice(AUTH_URL.length)
      const headers = new Headers(init.headers)
      calls.push({ path, headers })
      const route = routes[path]
      if (!route) throw new Error(`unexpected request to ${path}`)
      return route(headers)
    })
    return { calls, fetch: fetchImpl as unknown as typeof fetch }
  }
  const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
  const signedIn = (headers: Headers) =>
    headers.get('x-amplifygen3-session') === `${SESSION}=t1.sig`
      ? jsonResponse({ session: { id: 's1' }, user: { id: 'u1', email: 'a@example.com' } })
      : jsonResponse(null)

  test('forwards the jar as X-AmplifyGen3-Session, with no Cookie header', async () => {
    const s = backend({ '/get-session': signedIn, '/token': () => jsonResponse({ token }) })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${LIVE_JAR}; theme=dark`,
      fetch: s.fetch,
    })
    const { data, error } = await auth.getUser()

    expect(error).toBeNull()
    expect(data.user?.id).toBe('u1')
    for (const call of s.calls) {
      expect(call.headers.get('x-amplifygen3-session')).toBe(`${SESSION}=t1.sig`)
      expect(call.headers.get('cookie')).toBeNull()
      expect(call.headers.get('apikey')).toBe(PUBLISHABLE_KEY)
    }
  })

  test('reads a chunked jar from a Next.js-style cookies() getter', async () => {
    const s = backend({ '/get-session': signedIn })
    const half = Math.ceil(LIVE_JAR.length / 2)
    const jar: Record<string, string> = {
      [`${COOKIE}.0`]: LIVE_JAR.slice(0, half),
      [`${COOKIE}.1`]: LIVE_JAR.slice(half),
    }

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: { get: (name: string) => (jar[name] ? { value: jar[name] } : undefined) },
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('u1')
  })

  test('hands a session the backend changed to setCookies', async () => {
    const s = backend({
      '/get-session': (headers) => {
        const response = signedIn(headers)
        response.headers.set(
          'x-amplifygen3-set-session',
          JSON.stringify([`${SESSION}=t2.sig; Max-Age=600; Path=/`])
        )
        return response
      },
    })
    const setCookies = vi.fn()

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${LIVE_JAR}`,
      fetch: s.fetch,
      setCookies,
    })
    await auth.getUser()

    expect(setCookies).toHaveBeenCalledTimes(1)
    const [[cookie]] = setCookies.mock.calls[0]
    expect(cookie.name).toBe(COOKIE)
    expect(cookie.options).toMatchObject({
      path: '/',
      sameSite: 'lax',
      secure: true,
      httpOnly: false,
    })
    expect(JSON.parse(Buffer.from(cookie.value, 'base64url').toString())[SESSION].value).toBe(
      't2.sig'
    )
  })

  test('a setCookies that throws does not fail the read', async () => {
    const s = backend({
      '/get-session': (headers) => {
        const response = signedIn(headers)
        response.headers.set(
          'x-amplifygen3-set-session',
          JSON.stringify([`${SESSION}=t2.sig; Max-Age=600; Path=/`])
        )
        return response
      },
      '/token': () => jsonResponse({ token }),
    })
    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${LIVE_JAR}`,
      fetch: s.fetch,
      setCookies: () => {
        throw new Error('Cookies can only be modified in a Server Action or Route Handler')
      },
    })

    const { data, error } = await auth.getSession()

    expect(error).toBeNull()
    expect(data.session).not.toBeNull()
  })

  test('ignores the unprefixed cookie unless secureCookies is false', async () => {
    const plain = COOKIE.replace('__Host-', '')
    const s = backend({ '/get-session': signedIn })
    const make = (secureCookies?: boolean) =>
      createServerAuth({
        baseUrl: AUTH_URL,
        publishableKey: PUBLISHABLE_KEY,
        cookies: `${plain}=${LIVE_JAR}`,
        fetch: s.fetch,
        ...(secureCookies !== undefined && { secureCookies }),
      })

    expect((await make().getUser()).data.user).toBeNull()
    expect((await make(false).getUser()).data.user?.id).toBe('u1')
  })

  test('names the cookie after an explicit storageKey', async () => {
    const s = backend({ '/get-session': signedIn })
    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      storageKey: 'my-app-auth',
      cookies: `__Host-my-app-auth.session=${LIVE_JAR}`,
      fetch: s.fetch,
    })
    expect((await auth.getUser()).data.user?.id).toBe('u1')
  })

  test('falls back to the backend cookie once the backend refuses an expired jar', async () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    const s = backend({
      '/get-session': (headers) =>
        headers.get('cookie') === `${SESSION}=abc`
          ? jsonResponse({ session: { id: 's1' }, user: { id: 'u2' } })
          : jsonResponse(null),
      '/token': () => jsonResponse({ token }),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; ${SESSION}=abc`,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('u2')
    expect(s.calls[0].headers.get('x-amplifygen3-session')).toBe(`${SESSION}=t1.sig`)
    expect(s.calls[0].headers.get('cookie')).toBeNull()
    expect(s.calls[1].headers.get('x-amplifygen3-session')).toBeNull()
    expect((await auth.getSession()).error).toBeNull()
    expect(s.calls.slice(1).every((call) => call.headers.get('cookie') === `${SESSION}=abc`)).toBe(
      true
    )
  })

  test('prefers a live jar under the bare key over an expired one under the host key', async () => {
    const expired = jarCookie({ [SESSION]: { value: 'old.sig', expires: Date.now() - 1 } })
    const s = backend({ '/get-session': signedIn, '/token': () => jsonResponse({ token }) })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; __Host-backend-auth-token.session=${LIVE_JAR}`,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('u1')
    expect(s.calls[0].headers.get('x-amplifygen3-session')).toBe(`${SESSION}=old.sig`)
    expect(s.calls[1].headers.get('x-amplifygen3-session')).toBe(`${SESSION}=t1.sig`)
  })

  test('a live backend cookie wins over an expired jar the backend still accepts', async () => {
    const expired = jarCookie({ [SESSION]: { value: 'old.sig', expires: Date.now() - 1 } })
    const s = backend({
      '/get-session': (headers) =>
        headers.get('x-amplifygen3-session') === `${SESSION}=old.sig`
          ? jsonResponse({ session: { id: 's1' }, user: { id: 'jar-user' } })
          : headers.get('cookie') === `${SESSION}=abc`
            ? jsonResponse({ session: { id: 's2' }, user: { id: 'cookie-user' } })
            : jsonResponse(null),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; ${SESSION}=abc`,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('cookie-user')
    expect((await auth.getUser()).data.user?.id).toBe('cookie-user')
  })

  test('a live jar wins over an expired jar the backend still accepts', async () => {
    const expired = jarCookie({ [SESSION]: { value: 'old.sig', expires: Date.now() - 1 } })
    const s = backend({
      '/get-session': (headers) =>
        headers.get('x-amplifygen3-session') === `${SESSION}=old.sig`
          ? jsonResponse({ session: { id: 's1' }, user: { id: 'old-user' } })
          : signedIn(headers),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; __Host-backend-auth-token.session=${LIVE_JAR}`,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('u1')
  })

  test('an expired jar the backend accepts is used when nothing else holds a session', async () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    const s = backend({ '/get-session': signedIn })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}`,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('u1')
    expect(s.calls).toHaveLength(1)
  })

  test('a jar the backend clears falls through to the backend cookie and keeps its cookie', async () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    const setCookies = vi.fn()
    const s = backend({
      '/get-session': (headers) => {
        if (headers.get('x-amplifygen3-session')) {
          const response = jsonResponse(null)
          response.headers.set(
            'x-amplifygen3-set-session',
            JSON.stringify([`${SESSION}=; Max-Age=0; Path=/`])
          )
          return response
        }
        return headers.get('cookie') === `${SESSION}=abc`
          ? jsonResponse({ session: { id: 's2' }, user: { id: 'u2' } })
          : jsonResponse(null)
      },
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; ${SESSION}=abc`,
      setCookies,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('u2')
    expect(setCookies).not.toHaveBeenCalled()
  })

  test('a live jar the backend clears still decides alone, beside a planted backend cookie', async () => {
    const setCookies = vi.fn()
    const s = backend({
      '/get-session': (headers) => {
        if (!headers.get('x-amplifygen3-session')) {
          return jsonResponse({ session: { id: 's9' }, user: { id: 'planted' } })
        }
        const response = jsonResponse(null)
        response.headers.set(
          'x-amplifygen3-set-session',
          JSON.stringify([`${SESSION}=; Max-Age=0; Path=/`])
        )
        return response
      },
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${LIVE_JAR}; ${SESSION}=planted`,
      setCookies,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user).toBeNull()
    expect(s.calls.every((call) => call.headers.get('cookie') === null)).toBe(true)
    expect(setCookies).toHaveBeenCalled()
  })

  test('a network failure while picking is not kept as the pick', async () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    let calls = 0
    const fetchImpl = vi.fn(async (_url: unknown, init: RequestInit = {}) => {
      calls += 1
      if (calls <= 2) throw new TypeError('fetch failed')
      const headers = new Headers(init.headers)
      return headers.get('cookie') === `${SESSION}=abc`
        ? jsonResponse({ session: { id: 's2' }, user: { id: 'u2' } })
        : jsonResponse(null)
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; ${SESSION}=abc`,
      fetch: fetchImpl as unknown as typeof fetch,
    })

    expect((await auth.getUser()).error).not.toBeNull()
    expect((await auth.getUser()).data.user?.id).toBe('u2')
  })

  test('concurrent reads settle on the same source', async () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    const s = backend({
      '/get-session': (headers) =>
        headers.get('cookie') === `${SESSION}=abc`
          ? jsonResponse({ session: { id: 's2' }, user: { id: 'u2' } })
          : jsonResponse(null),
      '/token': () => jsonResponse({ token }),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; ${SESSION}=abc`,
      fetch: s.fetch,
    })
    const [user, session] = await Promise.all([auth.getUser(), auth.getSession()])

    expect(user.data.user?.id).toBe('u2')
    expect(session.data.session).not.toBeNull()
    const before = s.calls.length
    expect((await auth.getUser()).data.user?.id).toBe('u2')
    expect(s.calls).toHaveLength(before + 1)
    expect(s.calls[before].headers.get('cookie')).toBe(`${SESSION}=abc`)
  })

  test('a second jar read after the first answer drops its expired companion cookie', async () => {
    const hostJar = jarCookie({ [SESSION]: { value: 'old.sig', expires: Date.now() - 1 } })
    const bareJar = jarCookie({
      [SESSION]: { value: 't1.sig', expires: Date.now() + 600_000 },
      dont_remember: { value: 'true', expires: Date.now() - 1 },
    })
    const s = backend({
      '/get-session': (headers) =>
        headers.get('x-amplifygen3-session')?.startsWith(`${SESSION}=t1.sig`)
          ? jsonResponse({ session: { id: 's1' }, user: { id: 'u1' } })
          : jsonResponse(null),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${hostJar}; __Host-backend-auth-token.session=${bareJar}`,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('u1')
    expect(s.calls[1].headers.get('x-amplifygen3-session')).toBe(`${SESSION}=t1.sig`)
  })

  test('writes held for a failed pick are not released to a jar that loses later', async () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    const setCookies = vi.fn()
    let reads = 0
    const s = backend({
      '/get-session': (headers) => {
        reads += 1
        const clear = JSON.stringify([`${SESSION}=; Max-Age=0; Path=/`])
        if (reads <= 2) {
          const down = jsonResponse({ error: 'down' }, 503)
          if (reads === 1) down.headers.set('x-amplifygen3-set-session', clear)
          return down
        }
        if (headers.get('x-amplifygen3-session')) {
          const response = jsonResponse(null)
          response.headers.set('x-amplifygen3-set-session', clear)
          return response
        }
        return headers.get('cookie') === `${SESSION}=abc`
          ? jsonResponse({ session: { id: 's2' }, user: { id: 'u2' } })
          : jsonResponse(null)
      },
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; ${SESSION}=abc`,
      setCookies,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).error).not.toBeNull()
    expect((await auth.getUser()).data.user?.id).toBe('u2')
    expect(setCookies).not.toHaveBeenCalled()
  })

  test('a failed first pick is retried by the next read', async () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    let calls = 0
    const fetchImpl = vi.fn(async (_url: unknown, init: RequestInit = {}) => {
      calls += 1
      if (calls === 2) throw new Error('boom')
      const headers = new Headers(init.headers)
      return headers.get('cookie') === `${SESSION}=abc`
        ? jsonResponse({ session: { id: 's2' }, user: { id: 'u2' } })
        : jsonResponse(null)
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; ${SESSION}=abc`,
      fetch: fetchImpl as unknown as typeof fetch,
    })

    await expect(auth.getUser()).rejects.toThrow('boom')
    expect((await auth.getUser()).data.user?.id).toBe('u2')
  })

  test('a jar renewed by the first reply stays chosen after a later refusal', async () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    const setCookies = vi.fn()
    let reads = 0
    const s = backend({
      '/get-session': () => {
        reads += 1
        if (reads > 1) return jsonResponse(null)
        const response = jsonResponse({ session: { id: 's1' }, user: { id: 'u1' } })
        response.headers.set(
          'x-amplifygen3-set-session',
          JSON.stringify([`${SESSION}=t1.sig; Max-Age=600; Path=/`])
        )
        return response
      },
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${expired}; ${SESSION}=abc`,
      setCookies,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user?.id).toBe('u1')
    expect((await auth.getUser()).data.user).toBeNull()
    expect(s.calls.every((call) => call.headers.get('cookie') === null)).toBe(true)
    expect(setCookies).toHaveBeenCalled()
  })

  test('sends an expired companion cookie once, then drops it with the clock allowed', async () => {
    const jar = jarCookie({
      [SESSION]: { value: 't1.sig', expires: Date.now() + 600_000 },
      dont_remember: { value: 'true', expires: Date.now() - 1 },
    })
    const s = backend({ '/get-session': signedIn })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${jar}`,
      fetch: s.fetch,
    })
    await auth.getUser()
    await auth.getUser()

    expect(s.calls[0].headers.get('x-amplifygen3-session')).toBe(
      `${SESSION}=t1.sig; dont_remember=true`
    )
    expect(s.calls[1].headers.get('x-amplifygen3-session')).toBe(`${SESSION}=t1.sig`)
  })

  test('getSessionCookie reads the backend cookie behind an expired jar, as createServerAuth prefers it', () => {
    const expired = jarCookie({ [SESSION]: { value: 't1.sig', expires: Date.now() - 1 } })
    expect(getSessionCookie(`${COOKIE}=${expired}; ${SESSION}=abc`, { baseUrl: AUTH_URL })).toBe(
      'abc'
    )
  })

  test('a jar the backend no longer honours reads as signed out, even beside a backend cookie', async () => {
    // A same-site neighbour can plant a __Secure- or plain backend cookie, so the jar decides alone.
    const s = backend({
      '/get-session': (headers) =>
        headers.get('cookie')
          ? jsonResponse({ session: { id: 's1' }, user: { id: 'planted' } })
          : jsonResponse(null),
    })

    const auth = createServerAuth({
      baseUrl: AUTH_URL,
      publishableKey: PUBLISHABLE_KEY,
      cookies: `${COOKIE}=${LIVE_JAR}; ${SESSION}=planted`,
      fetch: s.fetch,
    })

    expect((await auth.getUser()).data.user).toBeNull()
    expect(s.calls.every((call) => call.headers.get('cookie') === null)).toBe(true)
  })

  test('getSessionCookie returns the jar session token for the backend whose baseUrl it is given', () => {
    const request = new Request('https://app.example.com/', {
      headers: { cookie: `${COOKIE}=${LIVE_JAR}` },
    })
    expect(getSessionCookie(request, { baseUrl: AUTH_URL })).toBe('t1.sig')
    expect(getSessionCookie(request, { baseUrl: 'https://other.example.com/auth' })).toBeNull()
    expect(getSessionCookie(request, { url: AUTH_URL })).toBe('t1.sig')
  })

  test('a Next.js-style cookie source that percent-decodes values still reads the jar', () => {
    const decoded = {
      get: (name: string) =>
        name === COOKIE ? { value: decodeURIComponent(LIVE_JAR) } : undefined,
    }
    expect(getSessionCookie(decoded, { baseUrl: AUTH_URL })).toBe('t1.sig')
  })
})

import { PostgrestClient } from '@aws-amplifygen3/postgrest-js'
import { afterEach } from 'vitest'
import { beforeEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import { BackendClient } from '../../src/index'
import { createClient } from '../../src/index'
import { Database } from '../types'

// The local (`aws amplifygen3 local run`) key sentinels. The SDK detects local mode from the
// loopback URL, not the key, so these are ordinary keys the caller passes -- literal here only for
// the tests.
const LOCAL_PUBLISHABLE_KEY = 'hpk_v1.local'

const URL = 'http://localhost:3000'
const KEY = 'some.fake.key'

describe('an unreachable backend', () => {
  test('auth.getSession and auth.signIn.email resolve to { error } with status 0, never reject', async () => {
    const offline = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    const client = createClient(URL, KEY, { global: { fetch: offline as unknown as typeof fetch } })

    const session = await client.auth.getSession()
    expect(session.error).toMatchObject({ name: 'AuthRetryableFetchError', status: 0 })
    const signedIn = await client.auth.signIn.email({ email: 'a@example.com', password: 'password123' })
    expect(signedIn.error).toMatchObject({ name: 'AuthRetryableFetchError', status: 0 })
  })
})

describe('BackendClient', () => {
  test('it should create the client connection', async () => {
    const supabase = createClient(URL, KEY)
    expect(supabase).toBeDefined()
    expect(supabase).toBeInstanceOf(BackendClient)
  })

  test('it should throw an error if no valid params are provided', async () => {
    expect(() => createClient('', KEY)).toThrow('backendUrl is required.')
    expect(() => createClient('', KEY)).toThrow(
      'If you pass AMPLIFY_BACKEND_URL, it is empty: run the app with "aws amplifygen3 local run", ' +
        'or deploy it with "aws amplifygen3 deploy".'
    )
    expect(() => createClient(URL, '')).toThrow(
      /publishableKey is required unless `awsCredentialsProvider` is set/
    )
    expect(() => new BackendClient(URL, undefined)).toThrow(/publishableKey is required/)
  })

  test('should validate backendUrl', () => {
    expect(() => createClient('https://xyz123.supabase.co', KEY)).not.toThrow()
    expect(() => createClient('http://localhost:54321', KEY)).not.toThrow()
    expect(() => createClient('http://[invalid', KEY)).toThrow(
      'Invalid backendUrl: Provided URL is malformed.'
    )
    expect(() =>
      createClient('postgresql://postgre:password@db.test.co:5432/postgres', KEY)
    ).toThrow('Invalid backendUrl: Must be a valid HTTP or HTTPS URL.')
    expect(() => createClient('http:/localhost:3000', KEY)).toThrow(
      'Invalid backendUrl: Must be a valid HTTP or HTTPS URL.'
    )

    expect(() => createClient('  https://xyz123.supabase.co  ', KEY)).not.toThrow()
    expect(() => createClient('http://user:pass@localhost:54321', KEY)).not.toThrow()
    expect(() => createClient('http://xyz123.supabase.co', KEY)).toThrow(
      /Invalid backendUrl: plaintext http:\/\/ to non-loopback host xyz123\.supabase\.co/
    )
  })

  describe('URL Construction', () => {
    test('should construct URLs correctly', () => {
      const client = createClient(URL, KEY)

      // @ts-ignore
      expect(client.authUrl.toString()).toEqual('http://localhost:3000/auth')
      // @ts-ignore
      expect(client.rest.url).toEqual('http://localhost:3000/rest')
    })

    test('should preserve paths in backendUrl', () => {
      const baseUrlWithPath = 'http://localhost:3000/custom/base'
      const client = createClient(baseUrlWithPath, KEY)

      // @ts-ignore
      expect(client.authUrl.toString()).toEqual('http://localhost:3000/custom/base/auth')
      // @ts-ignore
      expect(client.rest.url).toEqual('http://localhost:3000/custom/base/rest')
    })
  })

  describe('data-path retry', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    /** A fetch that answers every data request 503, counting them. */
    function unavailableFetch() {
      const dataCalls: string[] = []
      const fetch = vi.fn(async (input: any) => {
        if (String(input).includes('/rest/')) dataCalls.push(String(input))
        return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } })
      })
      return { dataCalls, fetch: fetch as any }
    }

    test('retries a transient GET in one layer, not once per layer', async () => {
      const { dataCalls, fetch } = unavailableFetch()
      const client = createClient(URL, KEY, { global: { fetch } })
      const pending = client
        .from('widgets')
        .select()
        .then((r) => r)
      await vi.advanceTimersByTimeAsync(120_000)
      expect((await pending).status).toBe(503)
      expect(dataCalls).toHaveLength(4)
    })

    test('db.retry: false sends a transient GET once', async () => {
      const { dataCalls, fetch } = unavailableFetch()
      const client = createClient(URL, KEY, { db: { retry: false }, global: { fetch } })
      const pending = client
        .from('widgets')
        .select()
        .then((r) => r)
      await vi.advanceTimersByTimeAsync(120_000)
      expect((await pending).status).toBe(503)
      expect(dataCalls).toHaveLength(1)
    })
  })

  describe('Custom Headers', () => {
    test('should have custom header set', () => {
      const customHeader = { 'X-Test-Header': 'value' }
      const request = createClient(URL, KEY, { global: { headers: customHeader } }).rpc('')
      //@ts-expect-error headers is protected attribute
      const requestHeader = request.headers.get('X-Test-Header')
      expect(requestHeader).toBe(customHeader['X-Test-Header'])
    })

    test('should merge custom headers with default headers', () => {
      const customHeader = { 'X-Test-Header': 'value' }
      const request = createClient(URL, KEY, { global: { headers: customHeader } }).rpc('')

      //@ts-expect-error headers is protected attribute
      const requestHeader = request.headers.get('X-Test-Header')
      expect(requestHeader).toBe(customHeader['X-Test-Header'])
      //@ts-expect-error headers is protected attribute
      expect(request.headers.get('X-Client-Info')).not.toBeNull()
    })
  })

  describe('Auth apikey header', () => {
    // Asserted on the WIRE rather than by reading a protected field: the gateway's
    // requirement is about what the request carries, and `client.auth` is now the
    // better-auth surface, which exposes no `headers`. The `Authorization` assertion is
    // the load-bearing half -- a Bearer here would make every /auth call look like a
    // service-token request and defeat cookie sign-in.
    const captureAuthRequest = async (options?: Parameters<typeof createClient>[2]) => {
      let headers: Record<string, string> = {}
      const fetchImpl = vi.fn(async (input: any, init?: any) => {
        // better-fetch may hand us a `Headers` instance, a plain object, or put the
        // headers on a Request as the first argument. Normalize all three, lowercased.
        const raw = init?.headers ?? (input instanceof Request ? input.headers : {})
        const entries: Array<[string, string]> =
          typeof raw?.entries === 'function'
            ? [...(raw.entries() as Iterable<[string, string]>)]
            : Object.entries(raw as Record<string, string>)
        headers = Object.fromEntries(entries.map(([k, v]) => [k.toLowerCase(), v]))
        return new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      })
      const client = createClient(URL, KEY, {
        ...(options ?? {}),
        global: { ...(options?.global ?? {}), fetch: fetchImpl as any },
      })
      await client.auth.getSession()
      expect(fetchImpl).toHaveBeenCalled()
      return headers
    }

    test('the auth client sends the branch apikey as a header (the gateway requires it on /auth/*)', async () => {
      const headers = await captureAuthRequest()
      expect(headers.apikey).toBe(KEY)
      expect(headers.authorization).toBeUndefined()
    })

    test('a global.headers.apikey overrides the default', async () => {
      const secret = 'secret.role.jwt'
      const headers = await captureAuthRequest({ global: { headers: { apikey: secret } } })
      expect(headers.apikey).toBe(secret)
      expect(headers.authorization).toBeUndefined()
    })

    test('auth.locale names the language of the backend\'s emails and errors on every /auth call', async () => {
      const headers = await captureAuthRequest({ auth: { locale: 'pt-BR' } })
      expect(headers['x-amplifygen3-locale']).toBe('pt-BR')
      expect(headers.apikey).toBe(KEY)
    })

    test('without auth.locale no locale header is sent, so the backend reads the browser', async () => {
      const headers = await captureAuthRequest()
      expect(headers['x-amplifygen3-locale']).toBeUndefined()
    })
  })

  describe('Storage Key', () => {
    test('should use default storage key based on project ref', () => {
      const client = createClient('https://project-ref.supabase.co', KEY)
      // @ts-ignore
      expect(client.storageKey).toBe('backend-project-ref-auth-token')
    })

    test('should use custom storage key when provided', () => {
      const customStorageKey = 'custom-storage-key'
      const client = createClient(URL, KEY, {
        auth: { storageKey: customStorageKey },
      })
      // @ts-ignore
      expect(client.storageKey).toBe(customStorageKey)
    })

    test('should handle undefined storageKey and headers', () => {
      const client = createClient(URL, KEY, {
        auth: { storageKey: undefined },
        global: { headers: undefined },
      })
      expect(client).toBeDefined()
      // @ts-ignore
      expect(client.storageKey).toBe('')
      // @ts-ignore
      expect(client.headers).toHaveProperty('X-Client-Info')
    })
  })

  describe('Schema Management', () => {
    test('should switch schema', () => {
      const client = createClient<Database>(URL, KEY)
      const schemaClient = client.schema('personal')
      expect(schemaClient).toBeDefined()
      expect(schemaClient).toBeInstanceOf(PostgrestClient)
    })
  })

  describe('Table/View Queries', () => {
    test('should query table with string relation', () => {
      const client = createClient<Database>(URL, KEY)
      const queryBuilder = client.from('users')
      expect(queryBuilder).toBeDefined()
    })
  })

  describe('RPC Calls', () => {
    test('should make RPC call with arguments', () => {
      const client = createClient<Database>(URL, KEY)
      const rpcCall = client.rpc('get_status', { name_param: 'test' })
      expect(rpcCall).toBeDefined()
    })

    test('should make RPC call with options', () => {
      const client = createClient<Database>(URL, KEY)
      const rpcCall = client.rpc('get_status', { name_param: 'test' }, { head: true })
      expect(rpcCall).toBeDefined()
    })
  })

  describe('Token Management', () => {
    describe('Token Resolution', () => {
      test('should resolve token from session', async () => {
        const expectedToken = 'test-jwt-token'
        const client = createClient(URL, KEY)

        client.auth.getSession = vi.fn().mockResolvedValue({
          data: { session: { access_token: expectedToken } },
        })

        // @ts-ignore - accessing private method
        const token = await client._getSessionToken()
        expect(token).toBe(expectedToken)
      })

      test('should return null when no session is available', async () => {
        const client = createClient(URL, KEY)

        client.auth.getSession = vi.fn().mockResolvedValue({
          data: { session: null },
        })

        // @ts-ignore - accessing private method
        const token = await client._getSessionToken()
        expect(token).toBeNull()
      })
    })

    describe('FetchWithAuth Token Integration', () => {
      // A well-formed (unverified) JWT the SDK will parse before attaching.
      const SESSION_JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1In0.sig'

      test('a signed-in session on a role-less key is sent as Authorization: Bearer (authenticated)', async () => {
        // A role-less key derives the bearer scheme, so the signed-in BetterAuth session is
        // attached as `Authorization: Bearer` -- the client is `anon` before sign-in and
        // `authenticated` after, with no option to set.
        const mockFetch = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          text: () => Promise.resolve('[]'),
          headers: new Headers(),
          json: () => Promise.resolve([]),
        })
        const client = createClient(URL, KEY, { global: { fetch: mockFetch } })

        client.auth.getSession = vi.fn().mockResolvedValue({
          data: { session: { access_token: SESSION_JWT } },
        })

        try {
          await client.from('test').insert({ name: 'x' })
        } catch {
          /* the fake backend may error; the request still reached fetch */
        }

        expect(mockFetch).toHaveBeenCalled()
        const init = (mockFetch.mock.calls[0]?.[1] ?? {}) as { headers?: any }
        const authHeader =
          init.headers && typeof init.headers.get === 'function'
            ? init.headers.get('Authorization')
            : (init.headers ?? {})['Authorization']
        expect(authHeader).toBe(`Bearer ${SESSION_JWT}`)
      })

      test('a role-less key with no active session makes an anon request (no Bearer, not blocked)', async () => {
        // Optional bearer: no session -> only the `apikey` is sent (anon), and the request still
        // reaches the network.
        const mockFetch = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          text: () => Promise.resolve('[]'),
          headers: new Headers(),
          json: () => Promise.resolve([]),
        })
        const client = createClient(URL, KEY, { global: { fetch: mockFetch } })
        client.auth.getSession = vi.fn().mockResolvedValue({ data: { session: null } })

        try {
          await client.from('test').insert({ name: 'x' })
        } catch {
          /* fake backend may error; the request still reached fetch */
        }

        expect(mockFetch).toHaveBeenCalled()
        const init = (mockFetch.mock.calls[0]?.[1] ?? {}) as { headers?: any }
        const authHeader =
          init.headers && typeof init.headers.get === 'function'
            ? init.headers.get('Authorization')
            : (init.headers ?? {})['Authorization']
        expect(authHeader ?? null).toBeNull()
      })

      test('an insert made right after an un-awaited sign-up is sent as the new user', async () => {
        // Through the real auth client: the sign-up is still in flight when the insert is made.
        // The insert waits for it and carries the new JWT, instead of going out as anon.
        const jwt = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(
          JSON.stringify({ sub: 'new-user', exp: Math.floor(Date.now() / 1000) + 3600 })
        ).toString('base64url')}.sig`
        let cookie = false
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        const restCalls: Array<{ url: string; init?: RequestInit }> = []
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
          })
        const routedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String((input as Request).url ?? input)
          if (url.endsWith('/auth/sign-up/email')) {
            await held
            cookie = true
            return json({ token: 'ignored', user: { id: 'new-user' } })
          }
          if (url.endsWith('/auth/get-session')) {
            return json(cookie ? { session: { id: 's' }, user: { id: 'new-user' } } : null)
          }
          if (url.endsWith('/auth/token')) return cookie ? json({ token: jwt }) : json({}, 401)
          restCalls.push({ url, init })
          return new Response(null, { status: 201 })
        })
        const client = createClient(URL, KEY, {
          global: { fetch: routedFetch as unknown as typeof fetch },
          db: { retry: false },
        })

        const signingUp = client.auth.signUp.email({
          email: 'new@example.com',
          password: 'pw-12345678',
        })
        // A query builder is lazy, so start the insert now, as an un-awaited sign-up's caller does.
        const inserting = client
          .from('notes')
          .insert({ body: 'first' })
          .then((result) => result)
        await new Promise((resolve) => setTimeout(resolve, 0))
        release()

        expect((await inserting).error).toBeNull()
        expect((await signingUp).error).toBeNull()
        expect(restCalls).toHaveLength(1)
        expect(new Headers(restCalls[0].init?.headers).get('Authorization')).toBe(`Bearer ${jwt}`)
      })

      test('an unreachable auth server leaves a signed-out client anon (the data request is still sent)', async () => {
        // Through the real auth client: every /auth/* request fails at the network level
        // (e.g. blocked by CORS), so the session lookup throws. A client that holds no
        // session must still make its public read as anon.
        const restCalls: Array<{ url: string; init?: RequestInit }> = []
        const routedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String((input as Request).url ?? input)
          if (url.includes('/auth/')) throw new TypeError('boom')
          restCalls.push({ url, init })
          return new Response('[]', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        })
        const client = createClient(URL, KEY, {
          global: { fetch: routedFetch as unknown as typeof fetch },
          db: { retry: false },
        })

        const { data, error } = await client.from('posts').select()

        expect(error).toBeNull()
        expect(data).toEqual([])
        expect(restCalls).toHaveLength(1)
        expect(restCalls[0].url).toContain('/rest/posts')
        expect(new Headers(restCalls[0].init?.headers).get('Authorization')).toBeNull()
      })

      test('a failed session lookup on a signed-in client is surfaced, never downgraded to anon', async () => {
        const mockFetch = vi
          .fn()
          .mockResolvedValue(
            new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
          )
        const client = createClient(URL, KEY, {
          global: { fetch: mockFetch },
          db: { retry: false },
        })
        client.auth.getSession = vi
          .fn()
          .mockResolvedValueOnce({ data: { session: { access_token: SESSION_JWT } } })
          .mockRejectedValueOnce(new TypeError('boom'))

        await client.from('test').select()
        expect(mockFetch).toHaveBeenCalledTimes(1)

        const { error } = await client.from('test').select()
        expect(error?.message).toContain('boom')
        expect(mockFetch).toHaveBeenCalledTimes(1)
      })

      test('a session lookup answered with an error on a signed-in client is surfaced too', async () => {
        const mockFetch = vi
          .fn()
          .mockResolvedValue(
            new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
          )
        const client = createClient(URL, KEY, {
          global: { fetch: mockFetch },
          db: { retry: false },
        })
        client.auth.getSession = vi
          .fn()
          .mockResolvedValueOnce({ data: { session: { access_token: SESSION_JWT } }, error: null })
          .mockResolvedValueOnce({ data: { session: null }, error: new Error('fetch failed') })

        await client.from('test').select()
        expect(mockFetch).toHaveBeenCalledTimes(1)

        const { error } = await client.from('test').select()
        expect(error?.message).toContain('fetch failed')
        expect(mockFetch).toHaveBeenCalledTimes(1)
      })

      test('sends the publishable key only as apikey when there is no session', async () => {
        const mockFetch = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          text: () => Promise.resolve('{}'),
          headers: new Headers(),
          json: () => Promise.resolve({}),
        })
        const client = createClient(URL, KEY, { global: { fetch: mockFetch } })

        client.auth.getSession = vi.fn().mockResolvedValue({
          data: { session: null },
        })

        await client.from('test').select('*')

        expect(mockFetch).toHaveBeenCalled()
        const [, options] = mockFetch.mock.calls[0]
        // No session -> the publishable key travels only as apikey, so the gateway
        // can validate it and inject the minted anon JWT. No Bearer fallback.
        expect(options.headers.get('apikey')).toBe(KEY)
        expect(options.headers.get('Authorization')).toBeNull()
      })

      test('a publishable key without a session is sent only as apikey', async () => {
        const PUBLISHABLE_KEY = 'hpk_v1.test123'
        const mockFetch = vi.fn().mockResolvedValueOnce({
          ok: true,
          status: 200,
          statusText: 'OK',
          text: () => Promise.resolve('{}'),
          headers: new Headers(),
          json: () => Promise.resolve({}),
        })

        const client = createClient(URL, PUBLISHABLE_KEY, { global: { fetch: mockFetch } })

        client.auth.getSession = vi.fn().mockResolvedValue({
          data: { session: null },
        })

        // With no session the key is sent as apikey and no Authorization Bearer, so the
        // gateway performs the publishable-key exchange.
        await client.from('test').select('*')
        const [, restOptions] = mockFetch.mock.calls[0]
        expect(restOptions.headers.get('apikey')).toBe(PUBLISHABLE_KEY)
        expect(restOptions.headers.get('Authorization')).toBeNull()
      })
    })
  })
})

describe('a session JWT the data plane refuses', () => {
  // An unexpired JWT for `sub`. The SDK parses a JWT but never verifies one.
  const jwt = (sub: string, n: number) =>
    `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, n, exp: Math.floor(Date.now() / 1000) + 3600 })
    ).toString('base64url')}.sig`
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  // How a local gateway and the Router refuse a bearer, before the request reaches the database.
  const LOCAL_REFUSAL = {
    code: 'invalid_credential',
    details: null,
    hint: null,
    message: 'bearer token not accepted',
  }
  const ROUTER_REFUSAL = {
    code: 'invalid_credential',
    message: 'The bearer token is not valid for this backend.',
  }

  /**
   * A backend the test drives. `/auth/token` mints the next of `mints` while the cookie session is
   * `alive`, and `/rest` answers `refusal` (401) to a bearer in `refused` and `[]` to anything else,
   * with no body to a `HEAD`. `rest` records each data request's Authorization header.
   */
  function backend(mints: string[]) {
    const state = {
      alive: true,
      refused: new Set<string>(),
      refusal: LOCAL_REFUSAL as object,
      getSessionStatus: 200,
      sessionReads: 0,
      tokenMints: 0,
      rest: [] as Array<string | null>,
    }
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String((input as Request).url ?? input)
      if (url.endsWith('/auth/get-session')) {
        state.sessionReads++
        if (state.getSessionStatus !== 200) {
          return json({ code: 'invalid_credential', message: 'refused' }, state.getSessionStatus)
        }
        return json(state.alive ? { session: { id: 's' }, user: { id: 'u1' } } : null)
      }
      if (url.endsWith('/auth/token')) {
        state.tokenMints++
        return state.alive ? json({ token: mints.shift() }) : json({}, 401)
      }
      const authorization = new Headers(init?.headers).get('Authorization')
      state.rest.push(authorization)
      const token = authorization?.replace(/^Bearer /, '')
      const respond = (body: unknown, status = 200) =>
        init?.method === 'HEAD' ? new Response(null, { status }) : json(body, status)
      return token && state.refused.has(token) ? respond(state.refusal, 401) : respond([])
    })
    return { state, fetch: fetch as unknown as typeof fetch }
  }

  test.each([
    ['a local gateway', LOCAL_REFUSAL],
    ['the Router', ROUTER_REFUSAL],
  ])(
    'refused by %s with the session gone: the session is dropped and later reads go out as anon',
    async (_who, refusal) => {
      const a = jwt('u1', 1)
      const { state, fetch } = backend([a])
      const client = createClient(URL, KEY, { global: { fetch } })
      expect((await client.from('posts').select()).error).toBeNull()

      // The stack was recreated: its signing keys and the user's session are gone.
      state.refused.add(a)
      state.refusal = refusal
      state.alive = false
      const refused = await client.from('posts').select()

      expect(refused.status).toBe(401)
      expect(refused.error?.code).toBe(refusal.code)
      expect(client.auth.$store.get().data).toBeNull()
      expect((await client.auth.getSession()).data.session).toBeNull()
      expect((await client.from('posts').select()).error).toBeNull()
      expect(state.rest).toEqual([`Bearer ${a}`, `Bearer ${a}`, null])
    }
  )

  test('refused with the session still live: re-sent once with a fresh JWT', async () => {
    const a = jwt('u1', 1)
    const b = jwt('u1', 2)
    const { state, fetch } = backend([a, b])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    state.refused.add(a)
    const { error } = await client.from('posts').select()

    expect(error).toBeNull()
    expect(state.rest).toEqual([`Bearer ${a}`, `Bearer ${a}`, `Bearer ${b}`])
    expect((await client.auth.getSession()).data.session?.access_token).toBe(b)
    expect(client.auth.$store.get().data?.session.access_token).toBe(b)
  })

  test('two requests refused at once share one re-read, and both are re-sent with it', async () => {
    const a = jwt('u1', 1)
    const b = jwt('u1', 2)
    const { state, fetch } = backend([a, b])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    state.refused.add(a)
    const [first, second] = await Promise.all([
      client.from('posts').select(),
      client.from('notes').select(),
    ])

    expect(first.error).toBeNull()
    expect(second.error).toBeNull()
    expect(state.tokenMints).toBe(2)
    expect(state.rest.filter((sent) => sent === `Bearer ${b}`)).toHaveLength(2)
    expect((await client.auth.getSession()).data.session?.access_token).toBe(b)
  })

  test('with db.retry false the refused request is not re-sent, and the next carries the fresh JWT', async () => {
    const a = jwt('u1', 1)
    const b = jwt('u1', 2)
    const { state, fetch } = backend([a, b])
    const client = createClient(URL, KEY, { global: { fetch }, db: { retry: false } })
    await client.from('posts').select()

    state.refused.add(a)
    expect((await client.from('posts').select()).status).toBe(401)
    expect((await client.from('posts').select()).error).toBeNull()
    expect(state.rest).toEqual([`Bearer ${a}`, `Bearer ${a}`, `Bearer ${b}`])
  })

  test('a backend that refuses the fresh JWT too gets one re-read for it, not one per request', async () => {
    const a = jwt('u1', 1)
    const b = jwt('u1', 2)
    const { state, fetch } = backend([a, b])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    state.refused.add(a)
    state.refused.add(b)
    expect((await client.from('posts').select()).status).toBe(401)
    expect((await client.from('posts').select()).status).toBe(401)

    expect(state.tokenMints).toBe(2)
    expect(state.rest).toEqual([`Bearer ${a}`, `Bearer ${a}`, `Bearer ${b}`, `Bearer ${b}`])
  })

  test('a fresh token that is not a JWT answers with the refusal', async () => {
    const a = jwt('u1', 1)
    const { state, fetch } = backend([a, 'not-a-jwt'])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    state.refused.add(a)
    const refused = await client.from('posts').select()

    expect(refused.status).toBe(401)
    expect(refused.error?.code).toBe(LOCAL_REFUSAL.code)
    expect(state.rest).toEqual([`Bearer ${a}`, `Bearer ${a}`])
  })

  test("a 401 from the database (a customer function's PT401) keeps the session", async () => {
    const a = jwt('u1', 1)
    const { state, fetch } = backend([a])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    state.refused.add(a)
    state.refusal = { code: 'PT401', message: 'not yours', details: null, hint: null }
    expect((await client.from('posts').select()).status).toBe(401)

    expect(state.sessionReads).toBe(1)
    expect((await client.auth.getSession()).data.session?.access_token).toBe(a)
  })

  test('a re-read the backend refuses (a wrong apikey) does not sign out', async () => {
    const a = jwt('u1', 1)
    const { state, fetch } = backend([a])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    state.refused.add(a)
    state.getSessionStatus = 401
    const refused = await client.from('posts').select()

    expect(refused.status).toBe(401)
    expect(refused.error?.code).toBe(LOCAL_REFUSAL.code)
    expect(client.auth.$store.get().data).not.toBeNull()
    expect(client.auth.$store.get().error).toMatchObject({ status: 401 })
  })

  test('a re-read the backend refuses is made once per JWT, not once per request', async () => {
    const a = jwt('u1', 1)
    const { state, fetch } = backend([a])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    // The publishable key was revoked: the Router refuses every request, the re-read included.
    state.refused.add(a)
    state.getSessionStatus = 401
    expect((await client.from('posts').select()).status).toBe(401)
    expect((await client.from('posts').select()).status).toBe(401)

    expect(state.sessionReads).toBe(2)
  })

  test('a re-read that fails while the auth database is down is tried again on the next refusal', async () => {
    const a = jwt('u1', 1)
    const { state, fetch } = backend([a])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    // The session is gone, but get-session fails and the token exchange answers 401.
    state.refused.add(a)
    state.alive = false
    state.getSessionStatus = 500
    expect((await client.from('posts').select()).status).toBe(401)
    expect(client.auth.$store.get().data).not.toBeNull()

    state.getSessionStatus = 200
    expect((await client.from('posts').select()).status).toBe(401)
    expect(client.auth.$store.get().data).toBeNull()
    expect(state.sessionReads).toBe(3)
  })

  test('a fresh JWT for another user: the refused request is not re-sent, the next one carries it', async () => {
    const a = jwt('u1', 1)
    const b = jwt('u2', 1)
    const { state, fetch } = backend([a, b])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    // Another tab signed in as someone else on the cookie the tabs share.
    state.refused.add(a)
    const refused = await client.from('posts').select()

    expect(refused.status).toBe(401)
    expect(refused.error?.code).toBe(LOCAL_REFUSAL.code)
    expect((await client.from('posts').select()).error).toBeNull()
    expect(state.rest).toEqual([`Bearer ${a}`, `Bearer ${a}`, `Bearer ${b}`])
  })

  test('a refused HEAD request is returned as is; the next refusal re-reads the session', async () => {
    const a = jwt('u1', 1)
    const b = jwt('u1', 2)
    const { state, fetch } = backend([a, b])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    state.refused.add(a)
    const head = await client.from('posts').select('*', { count: 'exact', head: true })
    expect(head.status).toBe(401)
    expect(state.sessionReads).toBe(1)

    expect((await client.from('posts').select()).error).toBeNull()
    expect(state.rest).toEqual([`Bearer ${a}`, `Bearer ${a}`, `Bearer ${a}`, `Bearer ${b}`])
  })

  test('a refused Request input is not re-sent, and the next request carries the fresh JWT', async () => {
    const a = jwt('u1', 1)
    const b = jwt('u1', 2)
    const { state, fetch } = backend([a, b])
    const client = createClient(URL, KEY, { global: { fetch } })
    await client.from('posts').select()

    // A Request's body is a one-shot stream, so it cannot be sent twice.
    state.refused.add(a)
    const send = (client as unknown as { fetch: typeof globalThis.fetch }).fetch
    const refused = await send(new Request(`${URL}/rest/v1/posts`, { method: 'POST', body: '{}' }))

    expect(refused.status).toBe(401)
    expect((await client.from('posts').select()).error).toBeNull()
    expect(state.rest).toEqual([`Bearer ${a}`, `Bearer ${a}`, `Bearer ${b}`])
  })

  test('an explicit webTokenProvider token is left alone', async () => {
    const a = jwt('u1', 1)
    const { state, fetch } = backend([])
    const client = createClient(URL, KEY, { global: { fetch }, webTokenProvider: () => a })

    state.refused.add(a)
    expect((await client.from('posts').select()).status).toBe(401)

    expect(state.sessionReads).toBe(0)
    expect(state.tokenMints).toBe(0)
    expect(state.rest).toEqual([`Bearer ${a}`])
  })
})

describe('BackendClient auth providers', () => {
  const awsProvider = async () => ({ accessKeyId: 'ak', secretAccessKey: 'sk' })
  const webProvider = () => 'a.web.jwt'
  // These exercise the REMOTE SigV4 provider paths, so they need a non-loopback URL (a loopback
  // URL is local mode, which signs with placeholder credentials -- covered by the local-dev
  // describe below).
  const REMOTE_URL = 'https://backend.example.com'

  test('allows neither provider (falls back to the publishable-key/anon flow)', () => {
    const client = createClient(REMOTE_URL, KEY)
    expect(client).toBeInstanceOf(BackendClient)
  })

  test('throws when both providers are supplied', () => {
    expect(() =>
      createClient(REMOTE_URL, KEY, {
        webTokenProvider: webProvider,
        awsCredentialsProvider: awsProvider,
      })
    ).toThrow(/cannot be used together/)
  })

  test('accepts awsCredentialsProvider alone', () => {
    expect(() =>
      createClient(REMOTE_URL, KEY, { awsCredentialsProvider: awsProvider })
    ).not.toThrow()
  })

  test('a publishable key + webTokenProvider constructs a bearer client (no AWS_ROLE_ARN needed)', () => {
    // A publishable key uses the bearer scheme, so the JWT is sent as a raw
    // `Authorization: Bearer` and no IAM role / AWS_ROLE_ARN is involved.
    const prev = process.env.AWS_ROLE_ARN
    delete process.env.AWS_ROLE_ARN
    try {
      expect(() => createClient(REMOTE_URL, KEY, { webTokenProvider: webProvider })).not.toThrow()
    } finally {
      if (prev === undefined) delete process.env.AWS_ROLE_ARN
      else process.env.AWS_ROLE_ARN = prev
    }
  })
})

describe('BackendClient local-dev keys', () => {
  const awsProvider = async () => ({ accessKeyId: 'ak', secretAccessKey: 'sk' })

  /** Capture the headers the client's fetch is called with. */
  function captureFetch() {
    const calls: Headers[] = []
    const fetch = vi.fn(async (_input: any, init?: any) => {
      calls.push(new Headers(init?.headers))
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    return { calls, fetch: fetch as any }
  }

  // The SDK never fabricates `X-AmplifyGen3-Identity` locally: `anon` sends only the `hpk_v1.local`
  // `apikey`, `authenticated` uses the bearer scheme (a real Bearer JWT the gateway validates), and
  // `service_role` is a SigV4-signed request (placeholder credentials; the gateway checks only that
  // it is signed). The gateway plays the Router locally.

  test('a local publishable key alone is a working anon client (only apikey, no X-AmplifyGen3-Identity)', async () => {
    const { calls, fetch } = captureFetch()
    const client = createClient('http://localhost:5431', LOCAL_PUBLISHABLE_KEY, {
      global: { fetch },
    })
    expect(client).toBeInstanceOf(BackendClient)

    await (client as any).fetch('http://localhost:5431/rest/widgets')

    expect(calls[0]!.get('apikey')).toBe(LOCAL_PUBLISHABLE_KEY)
    expect(calls[0]!.get('x-amplifygen3-identity')).toBeNull()
    expect(calls[0]!.get('authorization')).toBeNull()
  })

  test('a local publishable key + webTokenProvider is authenticated (apikey + Bearer, no X-AmplifyGen3-Identity)', async () => {
    const { calls, fetch } = captureFetch()
    // A well-formed (unverified) JWT; the data plane validates it, the SDK only parses it. The
    // role-less key derives the bearer scheme -- no `authScheme` option.
    const jwt = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyLTQyIn0.sig'
    const client = createClient('http://localhost:5431', LOCAL_PUBLISHABLE_KEY, {
      global: { fetch },
      webTokenProvider: () => jwt,
    })
    await (client as any).fetch('http://localhost:5431/rest/widgets')

    expect(calls[0]!.get('apikey')).toBe(LOCAL_PUBLISHABLE_KEY)
    expect(calls[0]!.get('authorization')).toBe(`Bearer ${jwt}`)
    expect(calls[0]!.get('x-amplifygen3-identity')).toBeNull()
  })

  test('awsCredentialsProvider is accepted against a local backend (it signs with placeholders)', () => {
    // The same call as against a deployed backend. Locally the provider is never called: the
    // request is signed with fixed placeholder credentials (resolveCredentials / fetchWithAuth
    // tests cover the signer), so no AWS credentials are needed.
    const provider = vi.fn(awsProvider)
    const client = createClient('http://localhost:5431', LOCAL_PUBLISHABLE_KEY, {
      awsCredentialsProvider: provider,
    })
    expect(client).toBeInstanceOf(BackendClient)
    expect(provider).not.toHaveBeenCalled()
  })

  test('local mode is detected from the loopback URL, not the key (127.0.0.1 works too)', async () => {
    const { calls, fetch } = captureFetch()
    // An ordinary-looking key against a loopback host: still local, so it rides as a bare apikey.
    const client = createClient('http://127.0.0.1:5431', 'some.arbitrary.key', {
      global: { fetch },
    })
    await (client as any).fetch('http://127.0.0.1:5431/rest/widgets')
    expect(calls[0]!.get('apikey')).toBe('some.arbitrary.key')
    expect(calls[0]!.get('authorization')).toBeNull()
  })

  test('the `local` option forces local mode for an aliased (non-loopback) host', async () => {
    const { calls, fetch } = captureFetch()
    const client = createClient('http://my-local-alias:5431', LOCAL_PUBLISHABLE_KEY, {
      global: { fetch },
      local: true,
    })
    await (client as any).fetch('http://my-local-alias:5431/rest/widgets')
    expect(calls[0]!.get('apikey')).toBe(LOCAL_PUBLISHABLE_KEY)
    expect(calls[0]!.get('authorization')).toBeNull()
  })
})

describe('a signed client whose backendUrl has a path is not sent', () => {
  const awsProvider = async () => ({ accessKeyId: 'ak', secretAccessKey: 'sk' })
  // A proxy path: the proxy strips the prefix and sends
  // the backend's own host, so a signature made over this host and path no longer matches what
  // the backend receives.
  const PROXY_URL = 'https://app.example.com/api/backend'
  const BRANCH_URL = 'https://br-abc.shard-0.us-east-2.backend.example.com'

  const b64url = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')
  /** A current-form publishable key whose `aud` names the branch's own endpoint. */
  const KEY_WITH_AUD = [
    b64url({ alg: 'HS256', typ: 'JWT', kid: 'amplifygen3-apikey-hmac-v1' }),
    b64url({ 'https://amplifygen3.aws/claims/apikey_type': 'publishable', aud: BRANCH_URL }),
    b64url('sig'),
  ].join('.')

  // Signing a deployed request needs a region; the placeholder hosts carry none, so give the
  // suite the ambient one a real Node server has.
  const savedRegion = process.env['AWS_REGION']
  beforeEach(() => {
    process.env['AWS_REGION'] = 'us-east-1'
  })
  afterEach(() => {
    if (savedRegion === undefined) delete process.env['AWS_REGION']
    else process.env['AWS_REGION'] = savedRegion
  })

  /** Records each URL sent; a data request gets the backend's answer to a mismatched signature. */
  function backendFetch() {
    const sent: string[] = []
    const fetch = vi.fn(async (input: any) => {
      sent.push(String(input))
      if (String(input).includes('/rest/')) {
        return new Response(
          JSON.stringify({ message: 'The request signature is not valid for this backend.' }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    return { sent, fetch: fetch as any }
  }

  test('constructs, and a data call returns the cause as an error without sending', async () => {
    const { sent, fetch } = backendFetch()
    const client = createClient(PROXY_URL, KEY, {
      awsCredentialsProvider: awsProvider,
      global: { fetch },
    })
    const { data, error, status } = await client.from('widgets').select()
    expect(data).toBeNull()
    // A rejected fetch reaches the caller as postgrest-js's network-error shape: status 0.
    expect(status).toBe(0)
    expect(error?.message).toMatch(/Invalid backendUrl for a SigV4-signed request/)
    expect(error?.message).toContain('has the path /api/backend/;')
    expect(error?.message).toMatch(/signature covers the host and path/)
    expect(error?.message).toContain(
      "use the backend's own endpoint URL."
    )
    expect(sent.filter((u) => u.includes('/rest/'))).toEqual([])
  })

  test("the error does not name the host in the publishable key's aud", async () => {
    const { sent, fetch } = backendFetch()
    const client = createClient(PROXY_URL, KEY_WITH_AUD, {
      awsCredentialsProvider: awsProvider,
      global: { fetch },
    })
    const { error } = await client.from('widgets').select()
    expect(error?.message).toMatch(/Invalid backendUrl for a SigV4-signed request/)
    expect(error?.message).not.toContain(BRANCH_URL)
    expect(sent).toEqual([])
  })

  test('the unsigned auth surface still sends through the proxy path', async () => {
    const { sent, fetch } = backendFetch()
    const client = createClient(PROXY_URL, KEY, {
      awsCredentialsProvider: awsProvider,
      global: { fetch },
    })
    await client.auth.signIn.email({ email: 'a@example.com', password: 'pw-12345678' })
    expect(sent.some((u) => u.startsWith(`${PROXY_URL}/auth/`))).toBe(true)
  })

  test('the same URL without awsCredentialsProvider sends unchanged', async () => {
    const { sent, fetch } = backendFetch()
    const client = createClient(PROXY_URL, KEY, { global: { fetch } })
    await client.from('widgets').select()
    expect(sent.some((u) => u.startsWith(`${PROXY_URL}/rest/widgets`))).toBe(true)
  })

  test("a repeated slash after the branch's own host is refused: it would be sent as //rest", async () => {
    const { sent, fetch } = backendFetch()
    const client = createClient(`${BRANCH_URL}//`, KEY, {
      awsCredentialsProvider: awsProvider,
      global: { fetch },
    })
    const { error } = await client.from('widgets').select()
    expect(error?.message).toContain('has the path //;')
    expect(sent).toEqual([])
  })

  test("a signed client on the branch's own URL sends", async () => {
    for (const url of [BRANCH_URL, `${BRANCH_URL}/`]) {
      const { sent, fetch } = backendFetch()
      const client = createClient(url, KEY, {
        awsCredentialsProvider: awsProvider,
        global: { fetch },
      })
      await client.from('widgets').select()
      expect(sent.some((u) => u.startsWith(`${BRANCH_URL}/rest/widgets`))).toBe(true)
    }
  })

  test('a local backend behind a path prefix still signs and sends (loopback, or local: true)', async () => {
    for (const [url, local] of [
      ['http://localhost:3000/custom/base', undefined],
      ['http://my-local-alias:5431/custom/base', true],
    ] as const) {
      const { sent, fetch } = backendFetch()
      const client = createClient(url, KEY, {
        awsCredentialsProvider: awsProvider,
        global: { fetch },
        local,
      })
      await client.from('widgets').select()
      expect(sent.some((u) => u.startsWith(`${url}/rest/widgets`))).toBe(true)
    }
  })
})

describe('a service client built with no publishable key', () => {
  const awsProvider = async () => ({ accessKeyId: 'ak', secretAccessKey: 'sk' })
  const BRANCH_URL = 'https://br-abc.shard-0.us-east-2.backend.example.com'

  const savedRegion = process.env['AWS_REGION']
  beforeEach(() => {
    process.env['AWS_REGION'] = 'us-east-1'
  })
  afterEach(() => {
    if (savedRegion === undefined) delete process.env['AWS_REGION']
    else process.env['AWS_REGION'] = savedRegion
  })

  /** Records the headers of each request sent, whether on `init` or on a `Request` input. */
  function captureFetch() {
    const sent: Array<{ url: string; headers: Headers }> = []
    const fetch = vi.fn(async (input: any, init?: any) => {
      const fromInput = input instanceof Request ? input.headers : undefined
      sent.push({
        url: input instanceof Request ? input.url : String(input),
        headers: new Headers(init?.headers ?? fromInput),
      })
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    return { sent, fetch: fetch as any }
  }

  test('signs every data request and sends no apikey', async () => {
    const { sent, fetch } = captureFetch()
    const provider = vi.fn(awsProvider)
    const client = createClient(BRANCH_URL, {
      awsCredentialsProvider: provider,
      global: { fetch },
    })

    const { error } = await client.from('widgets').select()

    expect(error).toBeNull()
    expect(provider).toHaveBeenCalled()
    const rest = sent.filter((r) => r.url.startsWith(`${BRANCH_URL}/rest/widgets`))
    expect(rest).toHaveLength(1)
    expect(rest[0]!.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /)
    expect(rest[0]!.headers.get('apikey')).toBeNull()
  })

  test('against a local backend it signs with placeholders and sends no apikey', async () => {
    const { sent, fetch } = captureFetch()
    const provider = vi.fn(awsProvider)
    const client = createClient('http://localhost:5431', {
      awsCredentialsProvider: provider,
      global: { fetch },
    })

    await client.from('widgets').select()

    expect(provider).not.toHaveBeenCalled()
    expect(sent[0]!.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /)
    expect(sent[0]!.headers.get('apikey')).toBeNull()
  })

  test('a caller-supplied apikey is still sent (and signed)', async () => {
    const { sent, fetch } = captureFetch()
    const client = createClient(BRANCH_URL, {
      awsCredentialsProvider: awsProvider,
      global: { fetch, headers: { apikey: 'caller.key' } },
    })

    await client.from('widgets').select()

    expect(sent[0]!.headers.get('apikey')).toBe('caller.key')
    expect(sent[0]!.headers.get('authorization')).toMatch(/SignedHeaders=[^,]*apikey/)
  })

  test('a keyed signed client still sends its publishable key', async () => {
    const { sent, fetch } = captureFetch()
    const client = createClient(BRANCH_URL, KEY, {
      awsCredentialsProvider: awsProvider,
      global: { fetch },
    })

    await client.from('widgets').select()

    expect(sent[0]!.headers.get('apikey')).toBe(KEY)
  })

  test('its auth client sends no apikey header', async () => {
    const { sent, fetch } = captureFetch()
    const client = createClient(BRANCH_URL, {
      awsCredentialsProvider: awsProvider,
      global: { fetch },
    })

    await client.auth.getSession()

    const auth = sent.filter((r) => r.url.startsWith(`${BRANCH_URL}/auth/`))
    expect(auth.length).toBeGreaterThan(0)
    for (const r of auth) expect(r.headers.get('apikey')).toBeNull()
  })

  test('a third argument after service options throws rather than being dropped', () => {
    expect(() =>
      (createClient as any)(
        BRANCH_URL,
        { awsCredentialsProvider: awsProvider },
        { db: { schema: 'reporting' } }
      )
    ).toThrow(/takes no third argument/)
  })

  test('a keyless client without awsCredentialsProvider throws, naming the fix', () => {
    expect(() => createClient(BRANCH_URL, {} as any)).toThrow(
      /publishableKey is required unless `awsCredentialsProvider` is set/
    )
  })
})

describe('PostgREST timeout configuration', () => {
  test('should accept timeout option through client configuration', () => {
    const client = createClient(URL, KEY, {
      db: { timeout: 5000 },
    })
    expect(client).toBeDefined()
    expect((client as any).rest).toBeDefined()
  })

  test('should work without timeout option', () => {
    const client = createClient(URL, KEY, {
      db: { schema: 'public' },
    })
    expect(client).toBeDefined()
    expect((client as any).rest).toBeDefined()
  })

  test('should allow timeout with other db options', () => {
    const client = createClient(URL, KEY, {
      db: {
        schema: 'public',
        timeout: 10000,
      },
    })
    expect(client).toBeDefined()
    expect((client as any).rest).toBeDefined()
  })
})

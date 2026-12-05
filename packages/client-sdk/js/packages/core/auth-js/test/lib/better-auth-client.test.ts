/**
 * The better-auth bridge: the seam where the upstream client's `{ data, error }`
 * envelope becomes this SDK's `AuthError` contract.
 *
 * The error-mapping cases mirror the taxonomy the hand-rolled `authRequest` carried
 * before this package depended on the real `better-auth` package, so the same
 * behaviours are still pinned — now against upstream's envelope rather than a
 * fetch wrapper this SDK owned.
 */
import { describe } from 'vitest'
import { expect } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import { asIsoString } from '../../src/lib/better-auth-client'
import { AUTH_BASE_PATH } from '../../src/lib/better-auth-client'
import { type BetterAuthResult } from '../../src/lib/better-auth-client'
import { buildBetterAuthClient } from '../../src/lib/better-auth-client'
import { DATABASE_REFUSAL_RETRY_BUDGET_MS } from '../../src/lib/better-auth-client'
import { normalizeRevivedDates } from '../../src/lib/better-auth-client'
import { parseRetryAfter } from '../../src/lib/better-auth-client'
import { unwrap } from '../../src/lib/better-auth-client'
import { withDatabaseRefusalRetry } from '../../src/lib/better-auth-client'
import { withProxyErrorPages } from '../../src/lib/better-auth-client'
import { withRequestId } from '../../src/lib/better-auth-client'
import { withRetryAfter } from '../../src/lib/better-auth-client'
import { AuthError } from '../../src/lib/errors'
import { isAuthRetryableFetchError } from '../../src/lib/errors'
import { AUTH_URL } from '../helpers/mock-auth-server'
import { cloudFrontErrorPage } from '../helpers/mock-auth-server'
import { jsonResponse } from '../helpers/mock-auth-server'

describe('unwrap', () => {
  test('returns the data when there is no error', () => {
    expect(unwrap({ data: { token: 'abc' }, error: null })).toEqual({ token: 'abc' })
  })

  test('uses message from a JSON error body', () => {
    const result: BetterAuthResult = { data: null, error: { message: 'boom', status: 400, code: 'X' } }
    expect(() => unwrap(result)).toThrow(AuthError)
    try {
      unwrap(result)
    } catch (e) {
      expect(e).toMatchObject({ message: 'boom', status: 400, code: 'X' })
    }
  })

  test('falls back to the status text when the body carries no message', () => {
    let caught: AuthError | undefined
    try {
      unwrap({ data: null, error: { status: 502, statusText: 'Bad Gateway', code: 'invalid' } })
    } catch (e) {
      caught = e as AuthError
    }
    expect(caught).toBeInstanceOf(AuthError)
    expect(caught?.message).toBe('Bad Gateway')
    expect(typeof caught?.message).toBe('string')
    expect(caught?.code).toBe('invalid')
  })

  test('falls back to the status code when there is neither a message nor a status text', () => {
    let caught: AuthError | undefined
    try {
      unwrap({ data: null, error: { status: 500 } })
    } catch (e) {
      caught = e as AuthError
    }
    // Regression guard carried over from the hand-rolled transport: the message must
    // always end up a string, never a boolean or `undefined`.
    expect(caught?.message).toBe('Auth request failed with status 500')
    expect(typeof caught?.message).toBe('string')
  })
})

describe('buildBetterAuthClient', () => {
  test("sends credentials: 'include' so the HTTP-only session cookie is attached", async () => {
    let seen: RequestInit | undefined
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      seen = init
      return jsonResponse({ ok: true })
    })
    const client = buildBetterAuthClient({ url: AUTH_URL, fetch: fetchImpl as unknown as typeof fetch })
    await client.$fetch('/health')
    expect(seen?.credentials).toBe('include')
  })

  test('sends the X-Client-Info header and any caller-supplied headers', async () => {
    let seen: Headers | undefined
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      seen = new Headers(init?.headers)
      return jsonResponse({ ok: true })
    })
    const client = buildBetterAuthClient({
      url: AUTH_URL,
      headers: { 'X-Extra': 'yes' },
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await client.$fetch('/health')
    expect(seen?.get('x-client-info')).toMatch(/^auth-js\//)
    expect(seen?.get('x-extra')).toBe('yes')
  })

  test('resolves paths against the auth base URL', async () => {
    const fetchImpl = vi.fn(async (_url: unknown) => jsonResponse({ token: 'a.b.c' }))
    const client = buildBetterAuthClient({ url: AUTH_URL, fetch: fetchImpl as unknown as typeof fetch })
    await client.token()
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(`${AUTH_URL}/token`)
  })

  test("appends the backend's basePath to a bare origin rather than better-auth's /api/auth default", async () => {
    const fetchImpl = vi.fn(async (_url: unknown) => jsonResponse({ token: 'a.b.c' }))
    const client = buildBetterAuthClient({
      url: 'https://backend.example.com',
      fetch: fetchImpl as unknown as typeof fetch,
    })
    await client.token()
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(
      `https://backend.example.com${AUTH_BASE_PATH}/token`
    )
  })

  test('a request with no response rejects with AuthRetryableFetchError, status 0, the cause kept', async () => {
    const down = new TypeError('network down')
    const fetchImpl = vi.fn(async () => {
      throw down
    })
    const client = buildBetterAuthClient({ url: AUTH_URL, fetch: fetchImpl as unknown as typeof fetch })
    // better-fetch rethrows a fetch rejection (`catchAllError` is unset), so the client
    // methods' AuthError catch returns this as `{ error }`.
    const err = await client.token().catch((e: unknown) => e)
    expect(isAuthRetryableFetchError(err)).toBe(true)
    expect(err).toMatchObject({ status: 0, message: 'network down' })
    expect((err as Error).cause).toBe(down)
  })

  test('any other rejection from the fetch is rethrown unchanged', async () => {
    const bug = new RangeError('custom fetch bug')
    const client = buildBetterAuthClient({
      url: AUTH_URL,
      fetch: (async () => {
        throw bug
      }) as unknown as typeof fetch,
    })
    await expect(client.token()).rejects.toBe(bug)
  })
})

describe('asIsoString', () => {
  test('serializes a Date the upstream parser revived', () => {
    expect(asIsoString(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z')
  })

  test('passes a string through unchanged', () => {
    expect(asIsoString('2026-01-02T03:04:05.000Z')).toBe('2026-01-02T03:04:05.000Z')
  })

  test('yields undefined for an absent or non-date value', () => {
    expect(asIsoString(undefined)).toBeUndefined()
    expect(asIsoString(null)).toBeUndefined()
    expect(asIsoString(42)).toBeUndefined()
  })
})

describe('normalizeRevivedDates', () => {
  test('serializes Dates at every depth, through arrays and nested objects', () => {
    const when = new Date('2026-01-02T03:04:05.000Z')
    expect(
      normalizeRevivedDates({
        createdAt: when,
        sessions: [{ expiresAt: when, device: { lastSeenAt: when } }],
      })
    ).toEqual({
      createdAt: '2026-01-02T03:04:05.000Z',
      sessions: [
        { expiresAt: '2026-01-02T03:04:05.000Z', device: { lastSeenAt: '2026-01-02T03:04:05.000Z' } },
      ],
    })
  })

  test('leaves every non-Date value untouched', () => {
    const body = { name: 'ada', count: 3, ok: true, missing: null, tags: ['a', 'b'] }
    expect(normalizeRevivedDates(body)).toEqual(body)
    expect(normalizeRevivedDates('plain')).toBe('plain')
    expect(normalizeRevivedDates(null)).toBeNull()
    expect(normalizeRevivedDates(undefined)).toBeUndefined()
  })

  test('does not rebuild a class instance, which is not ours to reshape', () => {
    class Opaque {
      constructor(public at: Date) {}
    }
    const instance = new Opaque(new Date('2026-01-02T03:04:05.000Z'))
    const result = normalizeRevivedDates({ instance })
    // Returned as-is: still the same instance, with its Date intact.
    expect(result.instance).toBe(instance)
    expect(result.instance.at).toBeInstanceOf(Date)
  })
})

describe('a 429 carries its retry hint to the error', () => {
  const tooMany = (headers: Record<string, string>, body: unknown = { message: 'Too many requests. Please try again later.' }) =>
    new Response(JSON.stringify(body), { status: 429, headers: { 'content-type': 'application/json', ...headers } })

  test("BetterAuth's X-Retry-After becomes AuthError.retryAfter, in seconds", async () => {
    const fetchImpl = vi.fn(async () => tooMany({ 'X-Retry-After': '42' }))
    const client = buildBetterAuthClient({ url: AUTH_URL, fetch: fetchImpl as unknown as typeof fetch })
    let caught: unknown
    try {
      unwrap((await client.signIn.email({ email: 'a@example.com', password: 'pw' })) as BetterAuthResult)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(AuthError)
    expect((caught as AuthError).status).toBe(429)
    expect((caught as AuthError).retryAfter).toBe(42)
    expect((caught as AuthError).message).toBe('Too many requests. Please try again later.')
    expect((caught as AuthError).toJSON()).toMatchObject({ status: 429, retryAfter: 42 })
  })

  test('a 429 without a code of its own gets over_request_rate_limit, with or without a hint', async () => {
    for (const headers of [{ 'X-Retry-After': '42' }, {}] as Record<string, string>[]) {
      const client = buildBetterAuthClient({ url: AUTH_URL, fetch: (async () => tooMany(headers)) as unknown as typeof fetch })
      const error = await client.signUp
        .email({ email: 'a@example.com', password: 'password1234', name: 'a' })
        .then((r) => {
          try {
            unwrap(r as BetterAuthResult)
          } catch (e) {
            return e as AuthError
          }
          throw new Error('expected the sign-up to fail')
        })
      expect(error.status).toBe(429)
      expect(error.code).toBe('over_request_rate_limit')
    }
  })

  test("a 429 that carries a code keeps it, and a non-429 gains none", () => {
    const err = (error: NonNullable<BetterAuthResult['error']>) => {
      try {
        unwrap({ data: null, error })
      } catch (e) {
        return e as AuthError
      }
      throw new Error('expected unwrap to throw')
    }
    expect(err({ status: 429, message: 'm', code: 'request_blocked' }).code).toBe('request_blocked')
    expect(err({ status: 401, message: 'm' }).code).toBeUndefined()
  })

  test('a standard Retry-After is read too, as seconds or as an HTTP date', () => {
    const now = Date.UTC(2026, 9, 30, 12, 0, 0)
    expect(parseRetryAfter('7', now)).toBe(7)
    expect(parseRetryAfter(new Date(now + 30_000).toUTCString(), now)).toBe(30)
    expect(parseRetryAfter(new Date(now - 30_000).toUTCString(), now)).toBe(0)
    expect(parseRetryAfter('soon', now)).toBeUndefined()
    expect(parseRetryAfter(null, now)).toBeUndefined()
  })

  test.each(['-1', '+1', '1.5', '2026-12-31T00:00:00Z', '9'.repeat(400)])(
    'does not interpret a malformed retry hint (%s) as an HTTP date',
    (value) => expect(parseRetryAfter(value)).toBeUndefined()
  )

  test.each([
    'Sun, 06 Nov 1994 08:49:37 GMT',
    'Sunday, 06-Nov-94 08:49:37 GMT',
    'Sun Nov  6 08:49:37 1994',
  ])('retains HTTP-date format support (%s)', (value) => {
    expect(parseRetryAfter(value, Date.UTC(1994, 10, 6, 8, 49, 7))).toBe(30)
  })

  test('interprets asctime as GMT in a non-UTC time zone', () => {
    const previous = process.env.TZ
    process.env.TZ = 'Asia/Tokyo'
    try {
      expect(parseRetryAfter('Sun Nov  6 08:49:37 1994', Date.UTC(1994, 10, 6, 8, 49, 7))).toBe(30)
    } finally {
      if (previous === undefined) delete process.env.TZ
      else process.env.TZ = previous
    }
  })

  test('X-Retry-After wins over Retry-After, and the rest of the body is kept', async () => {
    const wrapped = withRetryAfter(async () => tooMany({ 'X-Retry-After': '5', 'Retry-After': '99' }, { message: 'm', code: 'C' }))
    const res = await wrapped('https://x/auth/sign-in/email')
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ message: 'm', code: 'C', retryAfter: 5 })
  })

  test('a 429 without a hint, and every other response, pass through untouched', async () => {
    const plain = tooMany({})
    expect(await withRetryAfter(async () => plain)('https://x')).toBe(plain)
    const ok = jsonResponse({ ok: true })
    expect(await withRetryAfter(async () => ok)('https://x')).toBe(ok)
    const unauthorized = new Response('{}', { status: 401, headers: { 'x-retry-after': '3' } })
    expect(await withRetryAfter(async () => unauthorized)('https://x')).toBe(unauthorized)
  })

  test('a non-JSON 429 body still yields the hint', async () => {
    const wrapped = withRetryAfter(async () => new Response('slow down', { status: 429, headers: { 'X-Retry-After': '9' } }))
    expect(await (await wrapped('https://x')).json()).toEqual({ retryAfter: 9 })
  })

  test('without a caller fetch, the global fetch is used and wrapped', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => tooMany({ 'X-Retry-After': '3' })) as unknown as typeof fetch
    try {
      const client = buildBetterAuthClient({ url: AUTH_URL })
      const result = (await client.signIn.email({ email: 'a@example.com', password: 'pw' })) as BetterAuthResult
      expect(result.error?.retryAfter).toBe(3)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe('an HTML error page from a proxy in front of the backend', () => {
  async function signInError(response: Response): Promise<AuthError> {
    const client = buildBetterAuthClient({ url: AUTH_URL, fetch: (async () => response) as unknown as typeof fetch })
    try {
      unwrap((await client.signIn.email({ email: 'a@example.com', password: 'pw' })) as BetterAuthResult)
    } catch (e) {
      return e as AuthError
    }
    throw new Error('expected the sign-in to fail')
  }

  test('a CloudFront firewall (WAF) block becomes code request_blocked, naming the CloudFront request ID', async () => {
    const error = await signInError(cloudFrontErrorPage(403, 'Request blocked.', 'MJ_rw-1=='))
    expect(error).toBeInstanceOf(AuthError)
    expect(error.status).toBe(403)
    expect(error.code).toBe('request_blocked')
    expect(error.message).toMatch(/firewall/)
    expect(error.message).toContain('CloudFront request ID: MJ_rw-1==.')
    expect(error.message).toMatch(/8 KB/)
  })

  test('a CloudFront page that is not a block names CloudFront, with no code', async () => {
    const error = await signInError(cloudFrontErrorPage(504, 'The origin timed out.'))
    expect(error.status).toBe(504)
    expect(error.code).toBeUndefined()
    expect(error.message).toMatch(/CloudFront.*HTTP 504/)
  })

  test("another proxy's HTML 429 keeps its retry hint, and says a proxy answered", async () => {
    const error = await signInError(
      new Response('<html><body><h1>429 Too Many Requests</h1></body></html>', {
        status: 429,
        headers: { 'content-type': 'text/html', 'Retry-After': '5' },
      })
    )
    expect(error.status).toBe(429)
    expect(error.retryAfter).toBe(5)
    expect(error.message).toMatch(/^A proxy in front of the backend returned HTTP 429/)
  })

  test("the auth server's own errors pass through untouched", async () => {
    const json = jsonResponse({ message: 'Invalid email or password', code: 'INVALID_EMAIL_OR_PASSWORD' }, 401)
    expect(await withProxyErrorPages(async () => json)('https://x/auth/sign-in/email')).toBe(json)
    const plain = new Response('service role required', { status: 401, headers: { 'content-type': 'text/plain' } })
    expect(await withProxyErrorPages(async () => plain)('https://x/auth/sign-in/email')).toBe(plain)
    const ok = new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
    expect(await withProxyErrorPages(async () => ok)('https://x/auth/sign-in/email')).toBe(ok)
  })
})

describe("an error carries the response's x-request-id", () => {
  async function signInError(response: () => Response): Promise<AuthError> {
    const client = buildBetterAuthClient({ url: AUTH_URL, fetch: (async () => response()) as unknown as typeof fetch })
    try {
      unwrap((await client.signIn.email({ email: 'a@example.com', password: 'pw' })) as BetterAuthResult)
    } catch (e) {
      return e as AuthError
    }
    throw new Error('expected the sign-in to fail')
  }

  test("the auth server's JSON error gains requestId, and keeps its message and code", async () => {
    const error = await signInError(() =>
      new Response(JSON.stringify({ message: 'Invalid email or password', code: 'INVALID_EMAIL_OR_PASSWORD' }), {
        status: 401,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req-401' },
      })
    )
    expect(error).toBeInstanceOf(AuthError)
    expect(error.requestId).toBe('req-401')
    expect(error.message).toBe('Invalid email or password')
    expect(error.code).toBe('INVALID_EMAIL_OR_PASSWORD')
    expect(error.toJSON()).toMatchObject({ status: 401, requestId: 'req-401' })
  })

  test('a non-JSON error body gains requestId with the same message it had without one', async () => {
    const plain = (headers: Record<string, string>) => () =>
      new Response('service role required', { status: 403, statusText: 'Forbidden', headers: { 'content-type': 'text/plain', ...headers } })
    const without = await signInError(plain({}))
    const withId = await signInError(plain({ 'x-request-id': 'req-403' }))
    expect(withId.requestId).toBe('req-403')
    expect(withId.message).toBe(without.message)
    expect(withId.status).toBe(403)
  })

  test("a 429 keeps its retry hint alongside the request id", async () => {
    const error = await signInError(() =>
      new Response(JSON.stringify({ message: 'Too many requests.' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'X-Retry-After': '7', 'x-request-id': 'req-429' },
      })
    )
    expect(error.retryAfter).toBe(7)
    expect(error.requestId).toBe('req-429')
  })

  test('an error without the header has no requestId, and toJSON omits it', async () => {
    const error = await signInError(() => jsonResponse({ message: 'nope', code: 'X' }, 400))
    expect(error.requestId).toBeUndefined()
    expect(error.toJSON()).not.toHaveProperty('requestId')
  })

  test('a success passes through untouched', async () => {
    const ok = new Response('{}', { status: 200, headers: { 'x-request-id': 'r' } })
    expect(await withRequestId(async () => ok)('https://x')).toBe(ok)
  })
})

describe('a request the database refused is sent again', () => {
  // The backend auth server's answer to a request it could not get a database connection for.
  const refused = (code = 'DATABASE_UNAVAILABLE', headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ code, message: 'The database is not taking connections.' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'retry-after': '2', ...headers },
    })
  const signedIn = () => jsonResponse({ token: 't', user: { id: 'u', email: 'a@example.com' } })
  const noWait = async () => {}

  test('a sign-in through the client is re-sent after a refusal and gets the answer', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn().mockResolvedValueOnce(refused()).mockResolvedValue(signedIn())
      const client = buildBetterAuthClient({
        url: AUTH_URL,
        fetch: fetchImpl as unknown as typeof globalThis.fetch,
      })

      const pending = client.signIn.email({ email: 'a@example.com', password: 'password123' })
      await vi.advanceTimersByTimeAsync(5000)
      const { error } = await pending

      expect(error).toBeNull()
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      // The upstream client must still hand the transport a re-sendable input, not a Request.
      expect(fetchImpl.mock.calls[1][0]).toEqual(fetchImpl.mock.calls[0][0])
      expect(fetchImpl.mock.calls[1][1]).toBe(fetchImpl.mock.calls[0][1])
    } finally {
      vi.useRealTimers()
    }
  })

  test('waits what Retry-After asks, at least the minimum, with jitter', async () => {
    const waits: number[] = []
    const answers = [
      refused('DATABASE_UNAVAILABLE', { 'retry-after': '2' }),
      refused('DATABASE_CONNECTION_LIMIT', { 'retry-after': '0' }),
      refused('DATABASE_UNAVAILABLE', {
        'retry-after': new Date(Date.now() + 3000).toUTCString(),
      }),
      signedIn(),
    ]
    const base = vi.fn(async () => answers.shift()!)
    const fetch = withDatabaseRefusalRetry(base, async (ms) => void waits.push(ms))

    const response = await fetch(new URL('https://x/auth/sign-in/email'), {
      method: 'POST',
      body: '{}',
    })

    expect(response.status).toBe(200)
    expect(waits).toHaveLength(3)
    const [two, min, date] = waits
    expect(two).toBeGreaterThanOrEqual(2000)
    expect(two).toBeLessThanOrEqual(2400)
    expect(min).toBeGreaterThanOrEqual(1000)
    expect(min).toBeLessThanOrEqual(1200)
    expect(date).toBeGreaterThanOrEqual(1000)
    expect(date).toBeLessThanOrEqual(3600)
  })

  test('returns a refusal that asks for longer than the longest wait', async () => {
    const base = vi.fn(async () => refused('DATABASE_CONNECTION_LIMIT', { 'retry-after': '600' }))
    const response = await withDatabaseRefusalRetry(base, noWait)('https://x/auth/sign-in/email')

    expect(response.status).toBe(503)
    expect(base).toHaveBeenCalledTimes(1)
  })

  test('an abort during a wait ends it, and the re-send rejects', async () => {
    const controller = new AbortController()
    const base = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      return refused()
    })
    const fetch = withDatabaseRefusalRetry(base as unknown as typeof globalThis.fetch)

    const pending = fetch('https://x/auth/sign-in/email', { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(base).toHaveBeenCalledTimes(2)
  })

  // A clock the injected sleep moves forward, so a budget test takes no real time.
  const fakeClock = () => {
    let at = 0
    return {
      now: () => at,
      sleep: async (ms: number) => void (at += ms),
    }
  }

  test('keeps re-sending through a refusal that clears within the budget (a writer restart)', async () => {
    const clock = fakeClock()
    const base = vi.fn(async () => (clock.now() < 20_000 ? refused() : signedIn()))
    const response = await withDatabaseRefusalRetry(base, clock.sleep, clock.now)(
      'https://x/auth/sign-in/email'
    )

    expect(response.status).toBe(200)
    expect(clock.now()).toBeGreaterThanOrEqual(20_000)
    expect(clock.now()).toBeLessThanOrEqual(DATABASE_REFUSAL_RETRY_BUDGET_MS)
    // Far more than the five attempts a count budget allowed.
    expect(base.mock.calls.length).toBeGreaterThan(5)
  })

  test('returns the last refusal, unchanged, once the next wait would pass the budget', async () => {
    const clock = fakeClock()
    const answers: Response[] = []
    const base = vi.fn(async () => {
      const answer = refused()
      answers.push(answer)
      return answer
    })
    const response = await withDatabaseRefusalRetry(base, clock.sleep, clock.now)(
      'https://x/auth/sign-in/email'
    )

    expect(response).toBe(answers.at(-1))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'DATABASE_UNAVAILABLE' })
    // Stopped by time: within one longest jittered wait (2 s + 20%) of the budget, never past it.
    expect(clock.now()).toBeLessThanOrEqual(DATABASE_REFUSAL_RETRY_BUDGET_MS)
    expect(clock.now()).toBeGreaterThan(DATABASE_REFUSAL_RETRY_BUDGET_MS - 2400)
  })

  test('stops at the send cap when the clock does not move forward (a wall clock set back)', async () => {
    const stuck = () => 0
    const base = vi.fn(async () => refused())
    const response = await withDatabaseRefusalRetry(base, noWait, stuck)('https://x/auth/sign-in/email')

    expect(response.status).toBe(503)
    // As many sends as the budget holds at the shortest (1 s) wait, plus the first; never unbounded.
    expect(base.mock.calls.length).toBe(DATABASE_REFUSAL_RETRY_BUDGET_MS / 1000 + 1)
  })

  test('returns at once anything that is not a database refusal', async () => {
    for (const answer of [
      () => new Response('{"code":"DATABASE_UNAVAILABLE"}', { status: 503 }),
      () => refused('SOMETHING_ELSE'),
      () => new Response('Service Unavailable', { status: 503, headers: { 'retry-after': '1' } }),
      () =>
        new Response('{"code":"DATABASE_UNAVAILABLE"}', {
          status: 500,
          headers: { 'retry-after': '1' },
        }),
      () =>
        new Response('{"message":"slow down"}', { status: 429, headers: { 'retry-after': '1' } }),
    ]) {
      const base = vi.fn(async () => answer())
      const fetch = withDatabaseRefusalRetry(base, noWait)
      await fetch('https://x/auth/sign-in/email', { method: 'POST' })
      expect(base).toHaveBeenCalledTimes(1)
    }
  })

  test('does not re-send a body that cannot be sent twice', async () => {
    const base = vi.fn(async () => refused())
    const request = new Request('https://x/auth/sign-in/email', { method: 'POST', body: '{}' })
    await withDatabaseRefusalRetry(base, noWait)(request)
    expect(base).toHaveBeenCalledTimes(1)

    const stream = new ReadableStream({ start: (c) => c.close() })
    await withDatabaseRefusalRetry(base, noWait)('https://x/auth/sign-in/email', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit)
    expect(base).toHaveBeenCalledTimes(2)
  })
})

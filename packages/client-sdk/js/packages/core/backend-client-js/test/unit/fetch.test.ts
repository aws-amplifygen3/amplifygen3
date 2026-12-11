import { afterEach } from 'vitest'
import { beforeEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { type Mock } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import { BearerCredentials } from '../../src/lib/fetch'
import { fetchWithAuth } from '../../src/lib/fetch'
import { resolveFetch } from '../../src/lib/fetch'
import { SigV4Credentials } from '../../src/lib/fetch'
import { sendSigned } from '../../src/lib/sigv4'
import { sigV4Scheme } from '../../src/lib/sigv4'

// The local (`aws amplifygen3 local run`) publishable key. The SDK is unaware of its VALUE (it
// detects local mode from the loopback URL, not the key); it is literal here only to exercise that
// a local key rides through as a bare `apikey` unchanged.
const LOCAL_PUBLISHABLE_KEY = 'hpk_v1.local'

// Mock the signed transport so the wiring in fetchWithAuth can be tested without the
// (optional, Node-only) AWS SDK deps. The transport's signing/retry is covered by its own
// tests; here we only assert fetchWithAuth delegates to it on the SigV4 path (with the right
// auth scheme) and returns its response, and takes the anon path otherwise.
vi.mock('../../src/lib/sigv4', () => ({
  sendSigned: vi
    .fn()
    .mockResolvedValue({ response: { ok: true, fromTransport: true }, attempts: 1 }),
  sigV4Scheme: vi.fn().mockReturnValue({ scheme: 'sigv4' }),
}))

describe('fetch module', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Reset global fetch
    delete (global as any).fetch
    delete (global as any).Headers
  })

  describe('resolveFetch', () => {
    test('should use custom fetch when provided', () => {
      const customFetch = vi.fn()
      const result = resolveFetch(customFetch)
      expect(typeof result).toBe('function')
      result('test')
      expect(customFetch).toHaveBeenCalledWith('test')
    })

    test('should use global fetch when available', () => {
      const globalFetch = vi.fn()
      ;(global as any).fetch = globalFetch

      const result = resolveFetch()
      expect(typeof result).toBe('function')
      result('test')
      expect(globalFetch).toHaveBeenCalledWith('test')
    })

    test('should return native fetch when no custom fetch provided', () => {
      const result = resolveFetch()
      expect(typeof result).toBe('function')
    })
  })

  describe('fetchWithAuth', () => {
    test('sets the apikey and no Authorization on the anon path', async () => {
      const mockFetchImpl = vi.fn().mockResolvedValue({ ok: true })
      const mockSet = vi.fn()
      const mockHeadersImpl = vi.fn(function () {
        return {
          has: vi.fn().mockReturnValue(false),
          set: mockSet,
        }
      })

      ;(global as any).fetch = mockFetchImpl
      ;(global as any).Headers = mockHeadersImpl

      const publishableKey = 'hpk_v1.publishable'
      const authFetch = fetchWithAuth(publishableKey)
      await authFetch('https://example.com')

      // Without a SigV4 provider the request is anon: the publishable key travels only as
      // `apikey`, and no `Authorization` is attached (a user session is not a data-plane
      // credential). The gateway validates the key and injects the minted anon JWT.
      expect(mockSet).toHaveBeenCalledWith('apikey', publishableKey)
      expect(mockSet).not.toHaveBeenCalledWith('Authorization', expect.anything())
    })

    test('rejects a request that carries neither a configured key nor a caller apikey', async () => {
      const mockFetchImpl = vi.fn().mockResolvedValue({ ok: true })
      const mockHeadersImpl = vi.fn(function () {
        return {
          has: vi.fn().mockReturnValue(false),
          set: vi.fn(),
        }
      })

      ;(global as any).fetch = mockFetchImpl
      ;(global as any).Headers = mockHeadersImpl

      // No key configured and none supplied per-request.
      const authFetch = fetchWithAuth('')

      await expect(authFetch('https://example.com')).rejects.toThrow(/requires an API key/)
      expect(mockFetchImpl).not.toHaveBeenCalled()
    })

    test('rejects a keyless request on the bearer path too', async () => {
      const mockFetchImpl = vi.fn().mockResolvedValue({ ok: true })
      const mockHeadersImpl = vi.fn(function () {
        return {
          has: vi.fn().mockReturnValue(false),
          set: vi.fn(),
        }
      })
      ;(global as any).fetch = mockFetchImpl
      ;(global as any).Headers = mockHeadersImpl

      const authFetch = fetchWithAuth(undefined, undefined, new BearerCredentials(() => 'a.b.c'))

      await expect(authFetch('https://example.com')).rejects.toThrow(/requires an API key/)
      expect(mockFetchImpl).not.toHaveBeenCalled()
    })

    test('should not override existing apikey header', async () => {
      const mockResponse = { ok: true }
      const mockFetchImpl = vi.fn().mockResolvedValue(mockResponse)
      const mockSet = vi.fn()
      const mockHeadersImpl = vi.fn(function () {
        return {
          has: vi.fn().mockImplementation((key) => key === 'apikey'),
          set: mockSet,
        }
      })

      ;(global as any).fetch = mockFetchImpl
      ;(global as any).Headers = mockHeadersImpl

      const publishableKey = 'test-key'
      const authFetch = fetchWithAuth(publishableKey)
      await authFetch('https://example.com')

      expect(mockSet).not.toHaveBeenCalledWith('apikey', publishableKey)
    })

    describe("The backend's apikey scheme", () => {
      const setupHeaders = (existing: string[] = []) => {
        const mockSet = vi.fn()
        const mockHeadersImpl = vi.fn(function () {
          return {
            has: vi.fn().mockImplementation((key) => existing.includes(key)),
            set: mockSet,
          }
        })
        ;(global as any).fetch = vi.fn().mockResolvedValue({ ok: true })
        ;(global as any).Headers = mockHeadersImpl
        return mockSet
      }

      test('sends the publishable key as apikey and no Bearer on the anon path', async () => {
        // The publishable key is a KMS ciphertext, not a JWT. It travels only as
        // `apikey`; the gateway validates it and injects a minted anon JWT. Adding
        // it as a Bearer would fail JWT validation and suppress that translation.
        const mockSet = setupHeaders()
        const publishableKey = 'hpk_v1.AAAB'

        const authFetch = fetchWithAuth(publishableKey)
        await authFetch('https://backend.example.com/rest/widgets')

        expect(mockSet).toHaveBeenCalledWith('apikey', publishableKey)
        expect(mockSet).not.toHaveBeenCalledWith('Authorization', expect.anything())
      })

      test('preserves a caller-supplied apikey header', async () => {
        const mockSet = setupHeaders(['apikey'])

        const authFetch = fetchWithAuth('hpk_v1.AAAB')
        await authFetch('https://backend.example.com/rest/widgets')

        expect(mockSet).not.toHaveBeenCalledWith('apikey', expect.anything())
      })
    })

    describe('AWS SigV4 (awsCredentialsProvider)', () => {
      const setupHeaders = (existing: string[] = []) => {
        const mockSet = vi.fn()
        const mockHeadersImpl = vi.fn(function () {
          return {
            has: vi.fn().mockImplementation((key) => existing.includes(key)),
            set: mockSet,
          }
        })
        ;(global as any).fetch = vi.fn().mockResolvedValue({ ok: true })
        ;(global as any).Headers = mockHeadersImpl
        return mockSet
      }

      test('delegates to the signed transport with a SigV4 scheme and returns its response', async () => {
        setupHeaders()
        const credentialsProvider = vi.fn()

        const authFetch = fetchWithAuth(
          'hpk_v1.AAAB',
          undefined,
          new SigV4Credentials(credentialsProvider)
        )
        const result = await authFetch('https://backend.example.com/rest/widgets', {
          method: 'GET',
        })

        // Signing is no longer applied here: the transport signs + sends. fetchWithAuth builds
        // a SigV4 auth scheme from the credential provider and returns the transport's Response.
        expect(sigV4Scheme as Mock).toHaveBeenCalledWith({
          credentialsProvider,
          region: undefined,
        })
        expect(sendSigned as Mock).toHaveBeenCalledTimes(1)
        expect((sendSigned as Mock).mock.calls[0][0]).toMatchObject({
          authScheme: { scheme: 'sigv4' },
        })
        expect(result).toMatchObject({ fromTransport: true })
      })

      test('still sends the publishable key (apikey), no Bearer, when signing with SigV4', async () => {
        const mockSet = setupHeaders()
        const publishableKey = 'hpk_v1.AAAB'

        const authFetch = fetchWithAuth(publishableKey, undefined, new SigV4Credentials(vi.fn()))
        await authFetch('https://backend.example.com/rest/widgets')

        // The publishable key still travels as `apikey` (it identifies the branch and is part
        // of the signed header set); the AWS signature is the caller credential, so there is
        // no Bearer.
        expect(mockSet).toHaveBeenCalledWith('apikey', publishableKey)
        expect(mockSet).not.toHaveBeenCalledWith('Authorization', 'Bearer user-jwt')
      })

      test('a SigV4Credentials region is passed to the signer (the local signer pins one)', async () => {
        setupHeaders()
        const credentialsProvider = vi.fn()
        const authFetch = fetchWithAuth(
          LOCAL_PUBLISHABLE_KEY,
          undefined,
          new SigV4Credentials(credentialsProvider, 'us-east-1')
        )
        await authFetch('http://localhost:5431/rest/widgets')
        expect(sigV4Scheme as Mock).toHaveBeenCalledWith({
          credentialsProvider,
          region: 'us-east-1',
        })
        expect(sendSigned as Mock).toHaveBeenCalledTimes(1)
      })

      test('a caller-supplied apikey is signed instead of the client key', async () => {
        // The wrapper must not overwrite a caller's `apikey` (via global.headers) with the
        // client key, so the signed request carries the caller's value.
        const mockSet = setupHeaders(['apikey'])

        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, new SigV4Credentials(vi.fn()))
        await authFetch('https://backend.example.com/rest/widgets')

        // The client key is NOT forced over the caller's `apikey`, and the request is still
        // handed to the transport to sign.
        expect(mockSet).not.toHaveBeenCalledWith('apikey', 'hpk_v1.AAAB')
        expect(sendSigned as Mock).toHaveBeenCalledTimes(1)
      })

      test('does not sign (and keeps the apikey scheme) when no provider is given', async () => {
        const mockSet = setupHeaders()
        const authFetch = fetchWithAuth('hpk_v1.AAAB')
        await authFetch('https://backend.example.com/rest/widgets')

        expect(sendSigned as Mock).not.toHaveBeenCalled()
        expect(mockSet).toHaveBeenCalledWith('apikey', 'hpk_v1.AAAB')
      })

      test('throws (before signing) when a caller Authorization is combined with awsCredentialsProvider', async () => {
        // SigV4 and a caller-supplied Authorization (e.g. a token via global.headers) are
        // mutually exclusive; signing would silently clobber it, so
        // fetchWithAuth must fail fast rather than drop a credential.
        setupHeaders(['Authorization'])
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, new SigV4Credentials(vi.fn()))
        await expect(authFetch('https://backend.example.com/rest/widgets')).rejects.toThrow(
          /cannot be combined with a caller-supplied/
        )
        // Fails before any signing work.
        expect(sendSigned as Mock).not.toHaveBeenCalled()
      })

      test('throws when a Request input carries its own Authorization + awsCredentialsProvider', async () => {
        // The credential can also ride on a Request passed as `input` (fetchWithAuth is
        // a generic Fetch, and the signer reads a Request input's headers/method/body).
        // The guard must inspect the Request's headers too, not just init.headers, or the
        // SigV4 signature would silently overwrite it. `Request` is the real global here
        // (only `Headers` is mocked).
        setupHeaders() // init headers carry no Authorization
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, new SigV4Credentials(vi.fn()))
        const req = new Request('https://backend.example.com/rest/widgets', {
          headers: { Authorization: 'Bearer secret-key' },
        })
        await expect(authFetch(req)).rejects.toThrow(/cannot be combined with a caller-supplied/)
        expect(sendSigned as Mock).not.toHaveBeenCalled()
      })
    })

    describe('Bearer (BearerCredentials)', () => {
      // A well-formed (unverified) JWT: header {"alg":"none"}, payload {"sub":"u"}, dummy sig.
      const JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1In0.sig'

      const setupHeaders = (existing: string[] = []) => {
        const mockSet = vi.fn()
        const mockHeadersImpl = vi.fn(function () {
          return {
            has: vi.fn().mockImplementation((key) => existing.includes(key)),
            get: vi
              .fn()
              .mockImplementation((key) => (existing.includes(key) ? `Bearer ${JWT}` : null)),
            set: mockSet,
          }
        })
        const mockFetch = vi.fn().mockResolvedValue({ ok: true })
        ;(global as any).fetch = mockFetch
        ;(global as any).Headers = mockHeadersImpl
        return { mockSet, mockFetch }
      }

      test('sets Authorization: Bearer <token>, keeps the apikey, and does not sign', async () => {
        const { mockSet } = setupHeaders()
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, new BearerCredentials(() => JWT))
        await authFetch('https://backend.example.com/rest/widgets')

        expect(mockSet).toHaveBeenCalledWith('apikey', 'hpk_v1.AAAB')
        expect(mockSet).toHaveBeenCalledWith('Authorization', `Bearer ${JWT}`)
        // Bearer is the browser path: no AWS/smithy signing.
        expect(sendSigned as Mock).not.toHaveBeenCalled()
      })

      test('awaits an async token provider', async () => {
        const { mockSet } = setupHeaders()
        const authFetch = fetchWithAuth(
          'hpk_v1.AAAB',
          undefined,
          new BearerCredentials(() => Promise.resolve(JWT))
        )
        await authFetch('https://backend.example.com/rest/widgets')
        expect(mockSet).toHaveBeenCalledWith('Authorization', `Bearer ${JWT}`)
      })

      test('a REQUIRED bearer (default) throws when the token provider returns an empty token', async () => {
        setupHeaders()
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, new BearerCredentials(() => ''))
        await expect(authFetch('https://backend.example.com/rest/widgets')).rejects.toThrow(
          /returned an empty token/
        )
      })

      test('an OPTIONAL bearer with an empty token sends anon (apikey only, no Authorization)', async () => {
        const { mockSet, mockFetch } = setupHeaders()
        const authFetch = fetchWithAuth(
          'hpk_v1.AAAB',
          undefined,
          new BearerCredentials(() => '', true)
        )
        await authFetch('https://backend.example.com/rest/widgets')
        // Request is sent (no throw), with the apikey but NO Authorization header.
        expect(mockFetch).toHaveBeenCalled()
        expect(mockSet).toHaveBeenCalledWith('apikey', 'hpk_v1.AAAB')
        expect(mockSet).not.toHaveBeenCalledWith('Authorization', expect.anything())
      })

      test('answers 401 (does not send) when the token is not a well-formed JWT', async () => {
        const { mockFetch } = setupHeaders()
        const authFetch = fetchWithAuth(
          'hpk_v1.AAAB',
          undefined,
          new BearerCredentials(() => 'not-a-jwt')
        )
        const response = await authFetch('https://backend.example.com/rest/widgets')
        expect(response.status).toBe(401)
        expect((await response.json()).message).toMatch(/not sent: .*well-formed JWT/)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      test('throws when a caller Authorization header is already set', async () => {
        setupHeaders(['Authorization'])
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, new BearerCredentials(() => JWT))
        await expect(authFetch('https://backend.example.com/rest/widgets')).rejects.toThrow(
          /Bearer auth mode sets the `Authorization` header/
        )
      })
    })

    describe('local dev keys', () => {
      const setupHeaders = () => {
        const headers: Record<string, string> = {}
        const mockHeadersImpl = vi.fn(function () {
          return {
            has: vi.fn().mockImplementation((k: string) => k in headers),
            set: vi.fn().mockImplementation((k: string, v: string) => {
              headers[k] = v
            }),
            get: vi.fn().mockImplementation((k: string) => headers[k]),
          }
        })
        ;(global as any).fetch = vi.fn().mockResolvedValue({ ok: true })
        ;(global as any).Headers = mockHeadersImpl
        return headers
      }

      test('credentials that are neither known type throw', async () => {
        setupHeaders()
        const authFetch = fetchWithAuth(LOCAL_PUBLISHABLE_KEY, undefined, {
          provider: vi.fn(),
        } as any)
        await expect(authFetch('http://localhost:5431/rest/widgets')).rejects.toThrow(
          /Unrecognized credentials/
        )
      })

      // The SDK never fabricates `X-AmplifyGen3-Identity` for local dev. Local `anon` sends only the
      // standard `apikey` -- the gateway recognizes `hpk_v1.local` and mints + signs the identity
      // itself (it plays the Router locally). Local `authenticated` uses the bearer scheme and local
      // `service_role` the SigV4 scheme, both covered above (a local key does not change either).
      test('local publishable key + no credentials sends only apikey (anon), never X-AmplifyGen3-Identity', async () => {
        const headers = setupHeaders()
        const authFetch = fetchWithAuth(LOCAL_PUBLISHABLE_KEY)
        await authFetch('http://localhost:5431/rest/widgets')
        expect(headers['apikey']).toBe(LOCAL_PUBLISHABLE_KEY)
        expect(headers['x-amplifygen3-identity']).toBeUndefined()
      })
    })

    describe('transient transport retry (bearer / anon paths)', () => {
      // A valid JWT (3 base64url segments, JSON-object header + claims) so the bearer path's
      // `parseBearerToken` fail-fast does not trip.
      const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
      const jwt = `${b64({ alg: 'ES256' })}.${b64({ sub: 'u' })}.sig`
      const bearer = () => new BearerCredentials(async () => jwt, false)

      const mockResponse = (status: number, retryAfter: string | null = null) => ({
        ok: status < 400,
        status,
        headers: { get: () => retryAfter },
      })
      // A fetch that returns the given status sequence, then 200. Headers is mocked so
      // fetchWithAuth can assemble the request.
      const setupSeqFetch = (statuses: number[]) => {
        const impl = vi.fn()
        statuses.forEach((s) => impl.mockResolvedValueOnce(mockResponse(s)))
        impl.mockResolvedValue(mockResponse(200))
        ;(global as any).fetch = impl
        ;(global as any).Headers = vi.fn(function () {
          return { has: vi.fn().mockReturnValue(false), set: vi.fn() }
        })
        return impl
      }

      beforeEach(() => {
        vi.useFakeTimers()
        vi.spyOn(Math, 'random').mockReturnValue(0.5)
      })
      afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
      })

      test('bearer GET retries a 429, then succeeds', async () => {
        const impl = setupSeqFetch([429])
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, bearer())
        const p = authFetch('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(5000)
        const resp = (await p) as Response
        expect(impl).toHaveBeenCalledTimes(2)
        expect(resp.status).toBe(200)
      })

      test('anon GET retries a 503, then succeeds', async () => {
        const impl = setupSeqFetch([503])
        const authFetch = fetchWithAuth('hpk_v1.AAAB')
        const p = authFetch('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(5000)
        const resp = (await p) as Response
        expect(impl).toHaveBeenCalledTimes(2)
        expect(resp.status).toBe(200)
      })

      test('a POST is NOT retried on a 5xx (a write may have committed -- no duplicate)', async () => {
        const impl = setupSeqFetch([502])
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, bearer())
        const p = authFetch('https://b.example.com/rest/widgets', { method: 'POST', body: '{}' })
        await vi.advanceTimersByTimeAsync(5000)
        const resp = (await p) as Response
        expect(impl).toHaveBeenCalledTimes(1)
        expect(resp.status).toBe(502)
      })

      test('a POST IS retried on a 429 (a throttle is never served)', async () => {
        const impl = setupSeqFetch([429])
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, bearer())
        const p = authFetch('https://b.example.com/rest/widgets', { method: 'POST', body: '{}' })
        await vi.advanceTimersByTimeAsync(5000)
        const resp = (await p) as Response
        expect(impl).toHaveBeenCalledTimes(2)
        expect(resp.status).toBe(200)
      })

      test('gives up after the attempt cap, returning the last response', async () => {
        const impl = setupSeqFetch([429, 429, 429, 429, 429])
        const authFetch = fetchWithAuth('hpk_v1.AAAB')
        const p = authFetch('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(20000)
        const resp = (await p) as Response
        expect(impl).toHaveBeenCalledTimes(4)
        expect(resp.status).toBe(429)
      })

      test('a POST IS retried on a 503 carrying Retry-After (the gateway marks it not committed)', async () => {
        const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(503, '1'))
        const authFetch = fetchWithAuth('hpk_v1.AAAB', undefined, bearer())
        const p = authFetch('https://b.example.com/rest/widgets', { method: 'POST', body: '{}' })
        await vi.advanceTimersByTimeAsync(5000)
        const resp = (await p) as Response
        expect(impl).toHaveBeenCalledTimes(2)
        expect(resp.status).toBe(200)
      })

      test.each([
        ['anon', 429],
        ['anon', 503],
        ['bearer', 429],
        ['bearer', 503],
      ] as const)('honors an HTTP-date Retry-After on %s %i', async (mode, status) => {
        vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
        const retryAt = new Date(Date.now() + 10_000).toUTCString()
        const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(status, retryAt))
        const pending = fetchWithAuth(
          'hpk_v1.AAAB',
          undefined,
          mode === 'bearer' ? bearer() : undefined
        )('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(9_999)
        expect(impl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect((await pending).status).toBe(200)
        expect(impl).toHaveBeenCalledTimes(2)
      })

      test('retains delta-seconds Retry-After support', async () => {
        const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(503, '2'))
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(1_999)
        expect(impl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect((await pending).status).toBe(200)
        expect(impl).toHaveBeenCalledTimes(2)
      })

      test.each(['0', 'Mon, 30 Nov 2026 23:59:00 GMT'])(
        'retains initial backoff for a zero/past Retry-After (%s)',
        async (retryAfter) => {
          vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
          const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(503, retryAfter))
          const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
          await vi.advanceTimersByTimeAsync(374)
          expect(impl).toHaveBeenCalledTimes(1)
          await vi.advanceTimersByTimeAsync(1)
          expect(impl).toHaveBeenCalledTimes(2)
          expect((await pending).status).toBe(200)
        }
      )

      test.each([
        null,
        '',
        'not-a-date',
        '-1',
        '+1',
        '1.5',
        '2026-12-31T00:00:00Z',
        '9'.repeat(400),
      ])('uses exponential backoff for an absent or invalid hint (%s)', async (retryAfter) => {
        const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(503, retryAfter))
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(374)
        expect(impl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(impl).toHaveBeenCalledTimes(2)
        expect((await pending).status).toBe(200)
      })

      test('retry: false returns an HTTP-date response without waiting or resending', async () => {
        const impl = setupSeqFetch([]).mockResolvedValueOnce(
          mockResponse(503, new Date(Date.now() + 10_000).toUTCString())
        )
        const response = await fetchWithAuth('hpk_v1.AAAB', undefined, undefined, { retry: false })(
          'https://b.example.com/rest/widgets'
        )
        expect(response.status).toBe(503)
        expect(impl).toHaveBeenCalledTimes(1)
        expect(vi.getTimerCount()).toBe(0)
      })

      test('a POST waits for the HTTP-date on a retryable 503', async () => {
        vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
        const impl = setupSeqFetch([]).mockResolvedValueOnce(
          mockResponse(503, new Date(Date.now() + 10_000).toUTCString())
        )
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets', {
          method: 'POST',
          body: '{}',
        })
        await vi.advanceTimersByTimeAsync(9_999)
        expect(impl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect((await pending).status).toBe(200)
      })

      /** Records whether `p` has settled, and with what. */
      const track = (p: Promise<unknown>) => {
        const state: { settled: boolean; outcome?: unknown } = { settled: false }
        const settle = (outcome: unknown) => Object.assign(state, { settled: true, outcome })
        p.then(settle, settle)
        return state
      }

      test.each(
        ([429, 503] as const).flatMap((status) =>
          ['0', 'Mon, 30 Nov 2026 23:59:00 GMT'].map((hint) => [status, hint] as const)
        )
      )('keeps the successive backoff floor for %i with hint %s', async (status, hint) => {
        vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
        const original = mockResponse(status, hint)
        const impl = setupSeqFetch([]).mockResolvedValue(original)
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
        for (const [index, wait] of [375, 750, 1500].entries()) {
          await vi.advanceTimersByTimeAsync(wait - 1)
          expect(impl).toHaveBeenCalledTimes(index + 1)
          await vi.advanceTimersByTimeAsync(1)
          expect(impl).toHaveBeenCalledTimes(index + 2)
        }
        expect(await pending).toBe(original)
        await vi.advanceTimersByTimeAsync(10_000)
        expect(impl).toHaveBeenCalledTimes(4)
        expect(vi.getTimerCount()).toBe(0)
      })

      test('a positive hint never lowers the backoff floor on later attempts', async () => {
        const original = mockResponse(503, '1')
        const impl = setupSeqFetch([]).mockResolvedValue(original)
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(999)
        expect(impl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(impl).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1000)
        expect(impl).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(1499)
        expect(impl).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(await pending).toBe(original)
        expect(impl).toHaveBeenCalledTimes(4)
      })

      test('the zero-hint wait remains abortable', async () => {
        const impl = setupSeqFetch([]).mockResolvedValue(mockResponse(503, '0'))
        const controller = new AbortController()
        const state = track(
          fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets', {
            signal: controller.signal,
          })
        )
        await vi.advanceTimersByTimeAsync(100)
        expect(impl).toHaveBeenCalledTimes(1)
        expect(state.settled).toBe(false)
        controller.abort()
        await vi.advanceTimersByTimeAsync(0)
        expect(state).toEqual({ settled: true, outcome: controller.signal.reason })
        expect(vi.getTimerCount()).toBe(0)
      })

      test.each(
        (['anon', 'bearer'] as const).flatMap((mode) =>
          (['POST', 'PATCH', 'DELETE'] as const).flatMap((method) =>
            ([502, 503, 504] as const).flatMap((status) =>
              [null, '', 'not-a-date', '0', '1', '9'.repeat(400)].map(
                (hint) => [mode, method, status, hint] as const
              )
            )
          )
        )
      )(
        'shares write eligibility for %s %s after %i with hint %s',
        async (mode, method, status, hint) => {
          const original = mockResponse(status, hint)
          const impl = setupSeqFetch([]).mockResolvedValueOnce(original)
          const pending = fetchWithAuth(
            'hpk_v1.AAAB',
            undefined,
            mode === 'bearer' ? bearer() : undefined
          )('https://b.example.com/rest/widgets', { method, body: '{}' })
          const shouldRetry = status !== 502 && hint !== null
          await vi.advanceTimersByTimeAsync(2000)
          expect((await pending).status).toBe(shouldRetry ? 200 : status)
          expect(impl).toHaveBeenCalledTimes(shouldRetry ? 2 : 1)
          expect(vi.getTimerCount()).toBe(0)
        }
      )

      test('a HEAD with an invalid hint retains normal backoff', async () => {
        const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(503, 'not-a-date'))
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets', {
          method: 'HEAD',
        })
        await vi.advanceTimersByTimeAsync(374)
        expect(impl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect((await pending).status).toBe(200)
        expect(impl).toHaveBeenCalledTimes(2)
      })

      test.each(['anon', 'bearer'] as const)(
        'a %s POST can retry 429 despite an invalid hint',
        async (mode) => {
          const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(429, 'not-a-date'))
          const pending = fetchWithAuth(
            'hpk_v1.AAAB',
            undefined,
            mode === 'bearer' ? bearer() : undefined
          )('https://b.example.com/rest/widgets', { method: 'POST', body: '{}' })
          await vi.advanceTimersByTimeAsync(374)
          expect(impl).toHaveBeenCalledTimes(1)
          await vi.advanceTimersByTimeAsync(1)
          expect((await pending).status).toBe(200)
          expect(impl).toHaveBeenCalledTimes(2)
        }
      )

      test.each([null, 'not-a-date'])(
        'a later write response checks marker presence (%s)',
        async (hint) => {
          const original = mockResponse(503, hint)
          const impl = setupSeqFetch([])
            .mockResolvedValueOnce(mockResponse(503, '0'))
            .mockResolvedValueOnce(original)
          const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets', {
            method: 'POST',
            body: '{}',
          })
          await vi.advanceTimersByTimeAsync(2000)
          expect((await pending).status).toBe(hint === null ? 503 : 200)
          expect(impl).toHaveBeenCalledTimes(hint === null ? 2 : 3)
          expect(vi.getTimerCount()).toBe(0)
        }
      )

      test.each([0, 0.5, 1 - Number.EPSILON])(
        'jitters successive waits with random=%s',
        async (random) => {
          vi.mocked(Math.random).mockReturnValue(random)
          const impl = setupSeqFetch([503, 503, 503])
          const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
          for (const [index, base] of [500, 1000, 2000].entries()) {
            const wait = Math.floor(base * (0.5 + random / 2))
            await vi.advanceTimersByTimeAsync(wait - 1)
            expect(impl).toHaveBeenCalledTimes(index + 1)
            await vi.advanceTimersByTimeAsync(1)
            expect(impl).toHaveBeenCalledTimes(index + 2)
          }
          expect((await pending).status).toBe(200)
        }
      )

      test('also jitters network-error backoff', async () => {
        vi.mocked(Math.random).mockReturnValue(0)
        const impl = setupSeqFetch([]).mockRejectedValueOnce(new TypeError('fetch failed'))
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(249)
        expect(impl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect((await pending).status).toBe(200)
        expect(impl).toHaveBeenCalledTimes(2)
      })

      test('a valid hint remains a minimum even at the smallest jitter', async () => {
        vi.mocked(Math.random).mockReturnValue(0)
        const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(503, '1'))
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(999)
        expect(impl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect((await pending).status).toBe(200)
      })

      test.each(['resolve', 'reject', 'pending'] as const)(
        'releases a superseded body before sleeping even if cancel is %s',
        async (outcome) => {
          const original = new Response('busy', { status: 503 })
          const final = new Response('final')
          const cancel = vi.spyOn(original.body!, 'cancel')
          if (outcome === 'reject') cancel.mockRejectedValue(new Error('cancel failed'))
          if (outcome === 'pending') cancel.mockReturnValue(new Promise(() => {}))
          const keep = vi.spyOn(final.body!, 'cancel')
          const impl = setupSeqFetch([]).mockResolvedValueOnce(original).mockResolvedValue(final)
          const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
          await vi.advanceTimersByTimeAsync(0)
          expect(cancel).toHaveBeenCalledTimes(1)
          expect(impl).toHaveBeenCalledTimes(1)
          await vi.advanceTimersByTimeAsync(500)
          expect(await pending).toBe(final)
          expect(keep).not.toHaveBeenCalled()
          expect(await final.text()).toBe('final')
        }
      )

      // A custom fetch may return a body that is not a WHATWG stream: a Node stream has no
      // `cancel`, and another may return no promise or throw. None of them stops the retry.
      test.each([
        ['has no cancel', {}],
        ['cancel returns no promise', { cancel: (): undefined => undefined }],
        [
          'cancel throws',
          {
            cancel: (): never => {
              throw new Error('not a web stream')
            },
          },
        ],
      ] as const)('retries when a superseded body %s', async (_, body) => {
        const impl = setupSeqFetch([]).mockResolvedValueOnce({ ...mockResponse(503), body })
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(500)
        expect((await pending).status).toBe(200)
        expect(impl).toHaveBeenCalledTimes(2)
      })

      test.each(['nonretryable', 'ceiling', 'disabled', 'exhausted'] as const)(
        'keeps the returned body readable (%s)',
        async (reason) => {
          const final = new Response('original', {
            status: reason === 'nonretryable' ? 400 : 503,
            headers: reason === 'ceiling' ? { 'retry-after': '21' } : {},
          })
          const cancel = vi.spyOn(final.body!, 'cancel')
          const impl = setupSeqFetch([]).mockImplementation(() =>
            Promise.resolve(
              reason === 'exhausted' && impl.mock.calls.length < 4
                ? new Response('busy', { status: 503 })
                : final
            )
          )
          const pending = fetchWithAuth('hpk_v1.AAAB', undefined, undefined, {
            retry: reason !== 'disabled',
          })('https://b.example.com/rest/widgets')
          await vi.advanceTimersByTimeAsync(4000)
          expect(await pending).toBe(final)
          expect(cancel).not.toHaveBeenCalled()
          expect(await final.text()).toBe('original')
          expect(impl).toHaveBeenCalledTimes(reason === 'exhausted' ? 4 : 1)
        }
      )

      const retryAfterCases = (['anon', 'bearer'] as const).flatMap((mode) =>
        ([429, 503] as const).flatMap((status) =>
          (['seconds', 'date'] as const).map((format) => [mode, status, format] as const)
        )
      )

      test.each(retryAfterCases)(
        'returns the original %s %i response without waiting for a %s hint over 20s',
        async (mode, status, format) => {
          vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
          const hint = format === 'seconds' ? '21' : new Date(Date.now() + 21_000).toUTCString()
          const original = mockResponse(status, hint)
          const impl = setupSeqFetch([]).mockResolvedValueOnce(original)
          const response = await fetchWithAuth(
            'hpk_v1.AAAB',
            undefined,
            mode === 'bearer' ? bearer() : undefined
          )('https://b.example.com/rest/widgets')
          expect(response).toBe(original)
          expect(impl).toHaveBeenCalledTimes(1)
          expect(vi.getTimerCount()).toBe(0)
        }
      )

      test.each(retryAfterCases)(
        'honors an exactly 20s %s %i %s hint',
        async (mode, status, format) => {
          vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
          const hint = format === 'seconds' ? '20' : new Date(Date.now() + 20_000).toUTCString()
          const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(status, hint))
          const pending = fetchWithAuth(
            'hpk_v1.AAAB',
            undefined,
            mode === 'bearer' ? bearer() : undefined
          )('https://b.example.com/rest/widgets')
          await vi.advanceTimersByTimeAsync(19_999)
          expect(impl).toHaveBeenCalledTimes(1)
          await vi.advanceTimersByTimeAsync(1)
          expect((await pending).status).toBe(200)
          expect(impl).toHaveBeenCalledTimes(2)
        }
      )

      test.each(['2592000', '1' + '0'.repeat(308), 'Tue, 31 Dec 2030 00:00:00 GMT'])(
        'returns an oversized hint (%s) without scheduling a timer',
        async (hint) => {
          vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
          const original = mockResponse(503, hint)
          const impl = setupSeqFetch([]).mockResolvedValueOnce(original)
          const response = await fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
          expect(response).toBe(original)
          expect(impl).toHaveBeenCalledTimes(1)
          expect(vi.getTimerCount()).toBe(0)
        }
      )

      test.each(['20', '21'])(
        'applies the ceiling to a retryable POST with hint %s',
        async (hint) => {
          const original = mockResponse(503, hint)
          const success = mockResponse(200)
          const impl = setupSeqFetch([]).mockResolvedValueOnce(original).mockResolvedValue(success)
          const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets', {
            method: 'POST',
            body: '{}',
          })
          await vi.advanceTimersByTimeAsync(20_000)
          expect(await pending).toBe(hint === '21' ? original : success)
          expect(impl).toHaveBeenCalledTimes(hint === '21' ? 1 : 2)
        }
      )

      test('returns a later response whose hint exceeds the ceiling', async () => {
        const original = mockResponse(429, '21')
        const impl = setupSeqFetch([])
          .mockResolvedValueOnce(mockResponse(503, '0'))
          .mockResolvedValueOnce(original)
        const pending = fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets')
        await vi.advanceTimersByTimeAsync(500)
        expect(await pending).toBe(original)
        expect(impl).toHaveBeenCalledTimes(2)
        expect(vi.getTimerCount()).toBe(0)
      })

      test('a permitted Retry-After wait remains abortable', async () => {
        const impl = setupSeqFetch([]).mockResolvedValueOnce(mockResponse(503, '20'))
        const controller = new AbortController()
        const state = track(
          fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets', {
            signal: controller.signal,
          })
        )
        await vi.advanceTimersByTimeAsync(100)
        controller.abort()
        await vi.advanceTimersByTimeAsync(0)
        expect(state).toEqual({ settled: true, outcome: controller.signal.reason })
        expect(impl).toHaveBeenCalledTimes(1)
        expect(vi.getTimerCount()).toBe(0)
      })

      test('a GET the caller aborted rejects at once, without a backoff sleep', async () => {
        const controller = new AbortController()
        const impl = setupSeqFetch([]).mockImplementationOnce(async () => {
          controller.abort()
          throw controller.signal.reason
        })
        const state = track(
          fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets', {
            signal: controller.signal,
          })
        )
        await vi.advanceTimersByTimeAsync(0)
        expect(state).toEqual({ settled: true, outcome: controller.signal.reason })
        expect(impl).toHaveBeenCalledTimes(1)
      })

      test('an abort during the backoff sleep rejects at once', async () => {
        const impl = setupSeqFetch([503])
        const controller = new AbortController()
        const state = track(
          fetchWithAuth('hpk_v1.AAAB')('https://b.example.com/rest/widgets', {
            signal: controller.signal,
          })
        )
        await vi.advanceTimersByTimeAsync(100)
        controller.abort()
        await vi.advanceTimersByTimeAsync(0)
        expect(state).toEqual({ settled: true, outcome: controller.signal.reason })
        expect(impl).toHaveBeenCalledTimes(1)
      })
    })
  })
})

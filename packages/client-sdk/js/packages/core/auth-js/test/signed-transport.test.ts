import { createHash } from 'node:crypto'

import { afterEach } from 'vitest'
import { beforeEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import { sigV4Scheme } from '../src/lib/request-auth'
import { isTransientRetryable } from '../src/lib/signed-transport'
import { sendSigned } from '../src/lib/signed-transport'
import { queryFromRawSearch } from '../src/lib/sigv4'
import type { AwsCredentialsProvider } from '../src/lib/types'

/**
 * Offline proof for the signed data-plane transport: it signs with the right SigV4
 * canonicalization, retries 5xx via the SDK stack, and applies whatever auth scheme it is
 * given (SigV4 or bearer). Signing-parity against the running gateway is proven live (a real
 * 200 GET / 201 service_role write on a deployed backend); this locks the behaviour offline.
 *
 * A mock `fetch` stands in for the network, capturing the request the transport actually sends
 * (URL + signed headers) so we can inspect it.
 */
const STATIC_CREDS: AwsCredentialsProvider = async () => ({
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  sessionToken: 'FQoDYXdzEXAMPLEsessiontoken',
})

/** A mock fetch that records each call and replays a scripted status/body sequence. */
function mockFetch(
  script: Array<{ status: number; body?: string; headers?: Record<string, string> }> = [
    { status: 200, body: '[]' },
  ]
) {
  const calls: Array<{ url: string; init: RequestInit; headers: Record<string, string> }> = []
  let i = 0
  const fn = (async (url: any, init: any) => {
    const headers: Record<string, string> = {}
    ;(init.headers as Headers).forEach((v: string, k: string) => (headers[k] = v))
    calls.push({ url: String(url), init, headers })
    const step = script[Math.min(i, script.length - 1)]
    i++
    return new Response(step.body ?? '', {
      status: step.status,
      headers: { 'content-type': 'application/json', ...step.headers },
    })
  }) as unknown as typeof fetch
  return { fn, calls }
}

describe('sendSigned + sigV4Scheme (SigV4 auth)', () => {
  const FIXED = new Date('2026-01-02T03:04:05.000Z')
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FIXED)
  })
  afterEach(() => vi.useRealTimers())

  test('signs with service "amplifygen3" and covers host/apikey/x-amz-* in SignedHeaders', async () => {
    const { fn, calls } = mockFetch()
    const { response } = await sendSigned({
      input: 'https://b.example.com/rest/widgets?select=*',
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
      fetch: fn,
    })
    expect(response.status).toBe(200)
    const auth = calls[0].headers['authorization']
    expect(auth).toContain('AWS4-HMAC-SHA256')
    expect(auth).toContain('/us-east-1/amplifygen3/aws4_request')
    const signedHeaders = /SignedHeaders=([^,]+)/.exec(auth)![1].split(';')
    expect(signedHeaders).toEqual(expect.arrayContaining(['host', 'apikey', 'x-amz-content-sha256', 'x-amz-date']))
    // The session token is signed + sent for temporary credentials.
    expect(calls[0].headers['x-amz-security-token']).toBeDefined()
  })

  test('body hash (x-amz-content-sha256) matches the exact bytes sent', async () => {
    const { fn, calls } = mockFetch([{ status: 201, body: '[{"id":1}]' }])
    const payload = JSON.stringify({ name: 'ada', tags: ['a', 'b'] })
    await sendSigned({
      input: 'https://b.example.com/rest/widgets',
      init: { method: 'POST', body: payload },
      headers: new Headers({ apikey: 'hpk_v1.example', 'content-type': 'application/json' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
      fetch: fn,
    })
    const expected = createHash('sha256').update(payload, 'utf8').digest('hex')
    expect(calls[0].headers['x-amz-content-sha256']).toBe(expected)
    expect(calls[0].init.body).toBe(payload) // the signed bytes are the bytes sent
  })

  test('preserves the raw query (literal + stays +) and a pre-encoded path in the sent URL', async () => {
    const { fn, calls } = mockFetch()
    const url = 'https://b.example.com/rest/my%20table?ts=2020-01-01T00:00:00+00:00'
    await sendSigned({
      input: url,
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
      fetch: fn,
    })
    // The URL sent to fetch is the original href: `+` not turned into %20, path not re-escaped.
    expect(calls[0].url).toBe(url)
    expect(queryFromRawSearch('?ts=2020-01-01T00:00:00+00:00')).toEqual({ ts: '2020-01-01T00:00:00+00:00' })
  })
})

describe('sendSigned retry (via the SDK StandardRetryStrategy)', () => {
  test('retries a 503 and succeeds on the third attempt', async () => {
    const { fn, calls } = mockFetch([
      { status: 503, body: 'busy' },
      { status: 503, body: 'busy' },
      { status: 200, body: '[{"ok":true}]' },
    ])
    const result = await sendSigned({
      input: 'https://b.example.com/rest/widgets',
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
      fetch: fn,
      maxAttempts: 3,
    })
    expect(result.response.status).toBe(200)
    expect(result.attempts).toBe(3)
    expect(calls.length).toBe(3)
  }, 20000)

  test('releases superseded retry response bodies, keeps the returned one intact', async () => {
    // Each attempt gets a real Response with a spied body.cancel; the retried (503) one must be
    // cancelled, the returned (200) one must not.
    const responses = [new Response('busy', { status: 503 }), new Response('[{"ok":true}]', { status: 200 })]
    const cancels = responses.map((r) => vi.spyOn(r.body as ReadableStream, 'cancel').mockResolvedValue(undefined))
    let i = 0
    const fn = (async () => responses[i++]) as unknown as typeof fetch

    const result = await sendSigned({
      input: 'https://b.example.com/rest/widgets',
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
      fetch: fn,
      maxAttempts: 3,
    })
    expect(result.response.status).toBe(200)
    expect(cancels[0]).toHaveBeenCalled() // superseded 503 released
    expect(cancels[1]).not.toHaveBeenCalled() // returned 200 left readable
    expect(await result.response.text()).toBe('[{"ok":true}]')
  }, 20000)

  test('handles rejected body cleanup when a signed retry aborts', async () => {
    const controller = new AbortController()
    const reason = new DOMException('cancelled', 'AbortError')
    let stream: ReadableStreamDefaultController | undefined
    const busy = new Response(new ReadableStream({ start(value) { stream = value } }), {
      status: 503, headers: { 'retry-after': '0' },
    })
    let sends = 0
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const fn = (async () => {
      if (sends++ === 0) return busy
      controller.abort(reason)
      stream?.error(reason)
      throw reason
    }) as typeof fetch
    try {
      await expect(signedSend(fn, { signal: controller.signal })).rejects.toBe(reason)
      expect(sends).toBe(2)
      // A cleanup rejection must not escape after the caller handles the request rejection.
      await new Promise((resolve) => setTimeout(resolve, 0))
    } finally {
      vi.restoreAllMocks()
    }
  })

  test('releases the last superseded body when the loop exits via a thrown network error', async () => {
    // Attempt 1 returns a 503 (superseded); the next attempt throws before deserialize runs, so
    // the exhaustion error carries no __raw. The 503's body must still be released.
    const busy = new Response('busy', { status: 503 })
    const cancel = vi.spyOn(busy.body as ReadableStream, 'cancel').mockResolvedValue(undefined)
    let i = 0
    const fn = (async () => {
      if (i++ === 0) return busy
      throw new Error('network down')
    }) as unknown as typeof fetch

    await expect(
      sendSigned({
        input: 'https://b.example.com/rest/widgets',
        headers: new Headers({ apikey: 'hpk_v1.example' }),
        authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
        fetch: fn,
        maxAttempts: 3,
      })
    ).rejects.toThrow('network down')
    expect(cancel).toHaveBeenCalled()
  }, 20000)

  const signedSend = (fn: typeof fetch, init?: RequestInit) =>
    sendSigned({
      input: 'https://b.example.com/rest/widgets',
      init,
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
      fetch: fn,
      maxAttempts: 3,
    })

  test.each(['POST', 'PATCH', 'DELETE'])(
    'sends a %s answered 503 exactly once (the write may have been applied)',
    async (method) => {
      const { fn, calls } = mockFetch([{ status: 503, body: 'busy' }, { status: 200 }])
      const result = await signedSend(fn, { method, body: '{}' })
      expect(result.response.status).toBe(503)
      expect(calls.length).toBe(1)
    },
    20000
  )

  test('retries a POST answered 503 with Retry-After (the gateway marks it not committed)', async () => {
    const { fn, calls } = mockFetch([
      { status: 503, body: 'busy', headers: { 'retry-after': '0' } },
      { status: 201, body: '[]' },
    ])
    const result = await signedSend(fn, { method: 'POST', body: '{}' })
    expect(result.response.status).toBe(201)
    expect(calls.length).toBe(2)
  }, 20000)

  /** A fetch whose every send fails with a connection reset, counting the sends. */
  function resettingFetch() {
    const sent = { count: 0 }
    const fn = (async () => {
      sent.count++
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      })
    }) as unknown as typeof fetch
    return { fn, sent }
  }

  test('sends a POST whose connection reset exactly once', async () => {
    const { fn, sent } = resettingFetch()
    await expect(signedSend(fn, { method: 'POST', body: '{}' })).rejects.toThrow('fetch failed')
    expect(sent.count).toBe(1)
  }, 20000)

  test('still retries a GET whose connection reset', async () => {
    const { fn, sent } = resettingFetch()
    await expect(signedSend(fn)).rejects.toThrow('fetch failed')
    expect(sent.count).toBe(3)
  }, 20000)

  test('retries a GET whose send failed with an error code the AWS SDK does not list', async () => {
    let sends = 0
    const fn = (async () => {
      sends++
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
      })
    }) as unknown as typeof fetch
    await expect(signedSend(fn)).rejects.toThrow('fetch failed')
    expect(sends).toBe(3)
  }, 20000)

  test('does not re-send a GET the caller cancelled', async () => {
    const controller = new AbortController()
    let sends = 0
    const fn = (async () => {
      sends++
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
      throw controller.signal.reason
    }) as unknown as typeof fetch
    await expect(signedSend(fn, { signal: controller.signal })).rejects.toThrow('timed out')
    expect(sends).toBe(1)
  }, 20000)

  test('does NOT retry a 400 (client error) and resolves to the Response', async () => {
    const { fn, calls } = mockFetch([{ status: 400, body: '{"message":"bad"}' }])
    const result = await sendSigned({
      input: 'https://b.example.com/rest/widgets',
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
      fetch: fn,
      maxAttempts: 3,
    })
    expect(result.response.status).toBe(400)
    expect(calls.length).toBe(1)
  }, 20000)
})

describe('sigV4Scheme signing-region resolution', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  /** Send one request with no explicit `region` and return the credential scope's region. */
  async function regionSignedFor(url: string): Promise<string> {
    const { fn, calls } = mockFetch()
    await sendSigned({
      input: url,
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS }),
      fetch: fn,
      maxAttempts: 1,
    })
    return /Credential=[^/]+\/[^/]+\/([^/]+)\//.exec(calls[0].headers['authorization'])![1]
  }

  /**
   * The address shapes a signed request is sent to, each with the region its signature must be
   * scoped to. A backend's own host names its region, and the ambient region is only the
   * fallback. A new fronting shape (a proxy path, a host form) goes here, with the region
   * the backend verifies it against, so every shape is held to one rule.
   */
  const SIGNING_SHAPES: {
    name: string
    url: string
    ambient: { AWS_REGION?: string; AWS_DEFAULT_REGION?: string }
    region: string
  }[] = [
    {
      name: "a backend host in another region than the caller's shell",
      url: 'https://b.eu-west-1.cell1.example.com/rest/widgets',
      ambient: { AWS_REGION: 'us-east-1' },
      region: 'eu-west-1',
    },
    {
      name: 'a backend label that merely ends in a digit',
      url: 'https://my-service-2.eu-west-1.cell1.example.com/rest/widgets',
      ambient: { AWS_REGION: 'us-east-1' },
      region: 'eu-west-1',
    },
    {
      name: 'a backend named like a region (the rightmost region label wins)',
      url: 'https://us-east-2.eu-west-1.cell1.example.com/rest/widgets',
      ambient: { AWS_REGION: 'us-east-1' },
      region: 'eu-west-1',
    },
    {
      name: 'a host with no region label falls back to AWS_DEFAULT_REGION',
      url: 'https://b.example.com/rest/widgets',
      ambient: { AWS_DEFAULT_REGION: 'ap-south-1' },
      region: 'ap-south-1',
    },
    {
      name: 'the path never changes the order: the host label still wins',
      url: 'https://b.eu-west-1.cell1.example.com/some/prefix/rest/widgets',
      ambient: { AWS_REGION: 'us-east-1' },
      region: 'eu-west-1',
    },
  ]

  test.each(SIGNING_SHAPES)(
    'signs for the region its address shape names: $name',
    async (shape) => {
      delete process.env['AWS_REGION']
      delete process.env['AWS_DEFAULT_REGION']
      Object.assign(process.env, shape.ambient)
      expect(await regionSignedFor(shape.url)).toBe(shape.region)
    }
  )

  test('throws naming the knob to set when no region can be determined', async () => {
    delete process.env['AWS_REGION']
    delete process.env['AWS_DEFAULT_REGION']
    await expect(regionSignedFor('https://b.example.com/rest/widgets')).rejects.toThrow(
      /AWS_REGION/
    )
  })
})

describe('sendSigned auth-scheme seam', () => {
  test('applies whatever scheme it is given (a custom scheme sets its own header)', async () => {
    const { fn, calls } = mockFetch()
    // The transport delegates credential application to the scheme; a trivial custom scheme
    // proves the seam without any AWS deps.
    const customScheme = async () => async (request: any) => {
      request.headers['authorization'] = 'Custom the-token'
      return request
    }
    await sendSigned({
      input: 'https://b.example.com/rest/widgets',
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: customScheme,
      fetch: fn,
    })
    expect(calls[0].headers['authorization']).toBe('Custom the-token')
    expect(calls[0].headers['x-amz-date']).toBeUndefined()
  })
})

// The same eligibility predicate gates signed and anonymous/bearer data requests.
describe('shared transient response eligibility', () => {
  test.each(
    ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].flatMap((method) =>
      [400, 429, 500, 502, 503, 504].flatMap((status) =>
        [null, '', 'invalid', '1'].map((hint) => [method, status, hint] as const)
      )
    )
  )('%s / %i / hint=%s', (method, status, hint) => {
    const headers = new Headers(hint === null ? {} : { 'retry-after': hint })
    const read = method === 'GET' || method === 'HEAD'
    const expected =
      status === 429 ||
      ([502, 503, 504].includes(status) && (read || (status !== 502 && hint !== null)))
    expect(isTransientRetryable(status, method, headers)).toBe(expected)
  })
})

describe('signed write retry marker', () => {
  afterEach(() => vi.restoreAllMocks())
  test.each(
    ['POST', 'PATCH', 'DELETE'].flatMap((method) =>
      [502, 503, 504].flatMap((status) =>
        [null, '', 'invalid', '0'].map((hint) => [method, status, hint] as const)
      )
    )
  )('%s / %i / hint=%s uses the shared rule', async (method, status, hint) => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { fn, calls } = mockFetch([
      { status, body: 'original', headers: hint === null ? {} : { 'retry-after': hint } },
      { status: 200, body: 'final' },
    ])
    const result = await sendSigned({
      input: 'https://b.example.com/rest/widgets',
      init: { method, body: '{}' },
      headers: new Headers({ apikey: 'hpk_v1.example' }),
      authScheme: sigV4Scheme({ credentialsProvider: STATIC_CREDS, region: 'us-east-1' }),
      fetch: fn,
      maxAttempts: 3,
    })
    const retry = status !== 502 && hint !== null
    expect(result.response.status).toBe(retry ? 200 : status)
    expect(calls).toHaveLength(retry ? 2 : 1)
    expect(await result.response.text()).toBe(retry ? 'final' : 'original')
  })
})

import { describe } from 'vitest'
import { expect } from 'vitest'
import { it } from 'vitest'

import { type CorsHeaders } from '../../src/cors'
import { corsHeaders } from '../../src/cors'
import { createClient } from '../../src/index'

describe('CORS Module', () => {
  describe('corsHeaders', () => {
    it('should have all required CORS properties', () => {
      expect(corsHeaders).toHaveProperty('Access-Control-Allow-Origin')
      expect(corsHeaders).toHaveProperty('Access-Control-Allow-Headers')
      expect(corsHeaders).toHaveProperty('Access-Control-Allow-Methods')
    })

    it('should use wildcard origin by default', () => {
      expect(corsHeaders['Access-Control-Allow-Origin']).toBe('*')
    })

    it('should include the common SDK request headers', () => {
      const allowedHeaders = corsHeaders['Access-Control-Allow-Headers']

      expect(allowedHeaders).toContain('authorization')
      expect(allowedHeaders).toContain('x-client-info')
      expect(allowedHeaders).toContain('apikey')
      expect(allowedHeaders).toContain('content-type')
      expect(allowedHeaders).toContain('x-retry-count')
    })

    it('should include all HTTP methods including OPTIONS', () => {
      const allowedMethods = corsHeaders['Access-Control-Allow-Methods']

      expect(allowedMethods).toContain('GET')
      expect(allowedMethods).toContain('POST')
      expect(allowedMethods).toContain('PUT')
      expect(allowedMethods).toContain('PATCH')
      expect(allowedMethods).toContain('DELETE')
      expect(allowedMethods).toContain('OPTIONS')
    })

    it('should not include Access-Control-Allow-Credentials by default', () => {
      expect(corsHeaders).not.toHaveProperty('Access-Control-Allow-Credentials')
    })
  })

  describe('TypeScript types', () => {
    it('should export CorsHeaders type', () => {
      const headers: CorsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'test',
      }

      expect(headers).toBeDefined()
    })
  })

  describe('Integration scenarios', () => {
    it('should work for a server OPTIONS handler', () => {
      // Simulate OPTIONS preflight
      const preflightResponse = new Response('ok', { headers: corsHeaders })

      expect(preflightResponse.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(preflightResponse.headers.get('Access-Control-Allow-Headers')).toContain(
        'authorization'
      )
    })
  })
})

// Capture real query-builder requests so new SDK headers cannot silently outgrow the helper.
describe('data request CORS coverage', () => {
  const queries = [
    ['select', (client: ReturnType<typeof createClient>) => client.from('widgets').select()],
    [
      'single',
      (client: ReturnType<typeof createClient>) => client.from('widgets').select().single(),
    ],
    ['csv', (client: ReturnType<typeof createClient>) => client.from('widgets').select().csv()],
    [
      'explain text',
      (client: ReturnType<typeof createClient>) => client.from('widgets').select().explain(),
    ],
    [
      'explain json',
      (client: ReturnType<typeof createClient>) =>
        client.from('widgets').select().explain({ format: 'json' }),
    ],

    [
      'count',
      (client: ReturnType<typeof createClient>) =>
        client.from('widgets').select('*', { count: 'exact' }),
    ],
    [
      'insert',
      (client: ReturnType<typeof createClient>) =>
        client.from('widgets').insert({ id: 1 }).select(),
    ],
    [
      'upsert',
      (client: ReturnType<typeof createClient>) => client.from('widgets').upsert({ id: 1 }),
    ],
    [
      'update',
      (client: ReturnType<typeof createClient>) =>
        client.from('widgets').update({ name: 'new' }).eq('id', 1),
    ],
    [
      'delete',
      (client: ReturnType<typeof createClient>) => client.from('widgets').delete().eq('id', 1),
    ],
    [
      'schema',
      (client: ReturnType<typeof createClient>) => client.schema('other').from('widgets').select(),
    ],
    [
      'rpc',
      (client: ReturnType<typeof createClient>) => client.rpc('total', {}, { count: 'exact' }),
    ],
  ] as const

  it.each(queries)('allows headers emitted by %s', async (_name, query) => {
    const requests: Headers[] = []
    const client = createClient('http://localhost:3000', 'hpk_v1.local', {
      global: {
        fetch: async (input, init) => {
          if (!String(input).includes('/rest/')) return new Response('null')
          requests.push(new Headers(init?.headers))
          return new Response('[]', { headers: { 'content-type': 'application/json' } })
        },
      },
    })
    await query(client)
    expect(requests).toHaveLength(1)
    const allowed = corsHeaders['Access-Control-Allow-Headers'].toLowerCase().split(/,\s*/)
    for (const [name, value] of requests[0]) {
      // Origin is browser-controlled. Accept is checked: explain() uses a non-safelisted value.
      if (['origin', 'accept-language', 'content-language'].includes(name)) continue
      if (name === 'accept') {
        // Fetch's safelist is value-dependent: explain() includes quotes, unlike CSV/single.
        const unsafe = [...value].some((char) => {
          const code = char.charCodeAt(0)
          return (code < 0x20 && code !== 0x09) || code === 0x7f || '"():<>?@[\\]{}'.includes(char)
        })
        if (new TextEncoder().encode(value).length <= 128 && !unsafe) continue
      }
      expect(allowed, `CORS must allow ${name}`).toContain(name)
    }
  })

  it.each(['content-range', 'retry-after', 'x-request-id'])(
    'exposes %s to browser SDK readers',
    (name) => {
      const exposed = (corsHeaders['Access-Control-Expose-Headers'] ?? '')
        .toLowerCase()
        .split(/,\s*/)
      expect(exposed).toContain(name)
    }
  )
})

// Capture real auth requests in token mode, the mode a browser app on another origin uses.
describe('auth request CORS coverage', () => {
  it('allows the headers a token-mode sign-in sends', async () => {
    const requests: Headers[] = []
    const client = createClient('http://localhost:3000', 'hpk_v1.local', {
      auth: { authMode: 'token', sessionStore: 'memory', locale: 'es' },
      global: {
        fetch: async (input, init) => {
          if (String(input).includes('/auth/')) requests.push(new Headers(init?.headers))
          return new Response(
            JSON.stringify({ message: 'no', code: 'INVALID_EMAIL_OR_PASSWORD' }),
            {
              status: 401,
              headers: { 'content-type': 'application/json' },
            }
          )
        },
      },
    })
    await client.auth.signIn.email({ email: 'a@example.com', password: 'pw' })
    expect(requests.length).toBeGreaterThan(0)
    const allowed = corsHeaders['Access-Control-Allow-Headers'].toLowerCase().split(/,\s*/)
    for (const headers of requests) {
      for (const [name] of headers) {
        if (['origin', 'accept', 'accept-language', 'content-language'].includes(name)) continue
        expect(allowed, `CORS must allow ${name}`).toContain(name)
      }
    }
    expect(requests.some((h) => h.has('x-amplifygen3-session'))).toBe(true)
    expect(requests.some((h) => h.has('x-amplifygen3-locale'))).toBe(true)
  })

  // Sent only on an OAuth start, which needs a browser to navigate.
  it('allows the PKCE challenge header', () => {
    const allowed = corsHeaders['Access-Control-Allow-Headers'].toLowerCase().split(/,\s*/)
    expect(allowed).toContain('x-amplifygen3-code-challenge')
  })

  it.each(['x-amplifygen3-set-session', 'x-retry-after'])('exposes %s to auth-js', (name) => {
    const exposed = (corsHeaders['Access-Control-Expose-Headers'] ?? '').toLowerCase().split(/,\s*/)
    expect(exposed).toContain(name)
  })
})

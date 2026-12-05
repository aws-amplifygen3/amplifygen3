import { describe } from 'vitest'
import { expect } from 'vitest'
import { it } from 'vitest'

import { AuthInvalidJwtError } from '../src'
import { backendPath } from '../src/lib/helpers'
import { decodeJWT } from '../src/lib/helpers'
import { isLocalMode } from '../src/lib/helpers'
import { signedBaseUrlRefusal } from '../src/lib/helpers'
import { trimTrailingSlashes } from '../src/lib/helpers'

describe('decodeJWT', () => {
  it('should reject non-JWT strings', () => {
    expect(() => decodeJWT('non-jwt')).toThrow(new AuthInvalidJwtError('Invalid JWT structure'))
    expect(() => decodeJWT('aHR0.cDovL.2V4YW1wbGUuY29t')).toThrow(
      new AuthInvalidJwtError('JWT not in base64url format')
    )
  })

  it('should decode JWT successfully', () => {
    expect(
      decodeJWT(
        'eyJhbGciOiJFUzI1NiIsImtpZCI6ImZhM2ZmYzk5LTQ2MzUtNGIxOS1iNWMwLTZkNmE4ZDMwYzRlYiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL3Byb2plY3RyZWYuc3VwYWJhc2UuY28iLCJzdWIiOiI2OTAxMTJlNi04NThiLTQwYzctODBlNi05NmRiNjk3MTkyYjUiLCJhdWQiOiJhdXRoZW50aWNhdGVkIiwiZXhwIjoxODM4MDk5NjcwLCJpYXQiOjE3MzgwOTk2NzAsImVtYWlsIjoiIiwicGhvbmUiOiIiLCJhcHBfbWV0YWRhdGEiOnt9LCJ1c2VyX21ldGFkYXRhIjp7ImNvbG9yIjoiYmx1ZSJ9LCJyb2xlIjoiIiwiYWFsIjoiYWFsMSIsImFtciI6W3sibWV0aG9kIjoiYW5vbnltb3VzIiwidGltZXN0YW1wIjoxNzM4MDk5NjcwfV0sInNlc3Npb25faWQiOiI0YzZiMjg5NC00M2I0LTQ2YzQtYmQyZi0zNWM1OWVjNDRmZWYiLCJpc19hbm9ueW1vdXMiOnRydWV9.JcWCW3u4F9iFo1yV3OlxnosP7jLnOa2Q7LoPTxyFmvZc1_Kziimw8jD95EpXyTMEwKFt2dPSmWGkqdoJu6FV0Q'
      )
    ).toMatchInlineSnapshot(`
      {
        "header": {
          "alg": "ES256",
          "kid": "fa3ffc99-4635-4b19-b5c0-6d6a8d30c4eb",
          "typ": "JWT",
        },
        "payload": {
          "aal": "aal1",
          "amr": [
            {
              "method": "anonymous",
              "timestamp": 1738099670,
            },
          ],
          "app_metadata": {},
          "aud": "authenticated",
          "email": "",
          "exp": 1838099670,
          "iat": 1738099670,
          "is_anonymous": true,
          "iss": "https://projectref.supabase.co",
          "phone": "",
          "role": "",
          "session_id": "4c6b2894-43b4-46c4-bd2f-35c59ec44fef",
          "sub": "690112e6-858b-40c7-80e6-96db697192b5",
          "user_metadata": {
            "color": "blue",
          },
        },
        "raw": {
          "header": "eyJhbGciOiJFUzI1NiIsImtpZCI6ImZhM2ZmYzk5LTQ2MzUtNGIxOS1iNWMwLTZkNmE4ZDMwYzRlYiIsInR5cCI6IkpXVCJ9",
          "payload": "eyJpc3MiOiJodHRwczovL3Byb2plY3RyZWYuc3VwYWJhc2UuY28iLCJzdWIiOiI2OTAxMTJlNi04NThiLTQwYzctODBlNi05NmRiNjk3MTkyYjUiLCJhdWQiOiJhdXRoZW50aWNhdGVkIiwiZXhwIjoxODM4MDk5NjcwLCJpYXQiOjE3MzgwOTk2NzAsImVtYWlsIjoiIiwicGhvbmUiOiIiLCJhcHBfbWV0YWRhdGEiOnt9LCJ1c2VyX21ldGFkYXRhIjp7ImNvbG9yIjoiYmx1ZSJ9LCJyb2xlIjoiIiwiYWFsIjoiYWFsMSIsImFtciI6W3sibWV0aG9kIjoiYW5vbnltb3VzIiwidGltZXN0YW1wIjoxNzM4MDk5NjcwfV0sInNlc3Npb25faWQiOiI0YzZiMjg5NC00M2I0LTQ2YzQtYmQyZi0zNWM1OWVjNDRmZWYiLCJpc19hbm9ueW1vdXMiOnRydWV9",
        },
        "signature": Uint8Array [
          37,
          197,
          130,
          91,
          123,
          184,
          23,
          216,
          133,
          163,
          92,
          149,
          220,
          233,
          113,
          158,
          139,
          15,
          238,
          50,
          231,
          57,
          173,
          144,
          236,
          186,
          15,
          79,
          28,
          133,
          154,
          246,
          92,
          215,
          242,
          179,
          138,
          41,
          176,
          242,
          48,
          253,
          228,
          74,
          87,
          201,
          51,
          4,
          192,
          161,
          109,
          217,
          211,
          210,
          153,
          97,
          164,
          169,
          218,
          9,
          187,
          161,
          85,
          209,
        ],
      }
    `)
  })
})

describe('trimTrailingSlashes', () => {
  it.each([
    ['https://h.example', 'https://h.example'],
    ['https://h.example/', 'https://h.example'],
    ['https://h.example/auth///', 'https://h.example/auth'],
    ['///', ''],
    ['', ''],
  ])('%j gives %j', (input, expected) => {
    expect(trimTrailingSlashes(input)).toBe(expected)
  })

  it('keeps slashes that do not end the string, in linear time', () => {
    const input = `${'/'.repeat(200_000)}x`
    const start = performance.now()
    expect(trimTrailingSlashes(input)).toBe(input)
    expect(performance.now() - start).toBeLessThan(1_000)
  })
})

describe('backendPath', () => {
  it('collapses repeated slashes and drops a trailing one; the root is empty', () => {
    expect(backendPath(new URL('https://b.example.com'))).toBe('')
    expect(backendPath(new URL('https://b.example.com/'))).toBe('')
    expect(backendPath(new URL('https://b.example.com//'))).toBe('')
    expect(backendPath(new URL('https://b.example.com//auth/'))).toBe('/auth')
    expect(backendPath(new URL('https://b.example.com/a//b/auth'))).toBe('/a/b/auth')
  })
})

describe('signedBaseUrlRefusal', () => {
  const refusal = (url: string, rootPath: '' | '/auth') =>
    signedBaseUrlRefusal(new URL(url), { rootPath, label: 'baseUrl' })

  it('accepts the backend root, with or without one trailing slash', () => {
    for (const url of ['https://b.example.com', 'https://b.example.com/']) {
      expect(refusal(url, '')).toBeNull()
    }
    for (const url of ['https://b.example.com/auth', 'https://b.example.com/auth/']) {
      expect(refusal(url, '/auth')).toBeNull()
    }
  })

  it('refuses any other path, naming it and the fix', () => {
    const reason = refusal('https://app.example.com/api/auth', '/auth')
    expect(reason).toContain(
      'Invalid baseUrl for a SigV4-signed request: https://app.example.com/api/auth ' +
        'has the path /api/auth;'
    )
    expect(reason).toContain(
      "use the backend's own endpoint URL plus /auth."
    )
    expect(refusal('https://b.example.com', '/auth')).toContain('has the path /;')
    expect(refusal('https://b.example.com/auth', '')).toContain('has the path /auth;')
  })

  it('refuses a path prefix in front of the root, as any proxy would strip', () => {
    for (const [url, rootPath] of [
      ['https://app.example.com/backend', ''],
      ['https://app.example.com/backend/auth', '/auth'],
      ['https://b.example.com/x/auth', '/auth'],
    ] as const) {
      expect(refusal(url, rootPath), url).not.toBeNull()
    }
  })

  it('refuses a repeated slash: the backend routes the path as sent', () => {
    expect(refusal('https://b.example.com//', '')).toContain('has the path //;')
    expect(refusal('https://b.example.com//auth', '/auth')).toContain('has the path //auth;')
  })

  it('never repeats userinfo or a query from the URL', () => {
    const reason = refusal('https://user:secret@app.example.com/p/auth?token=t', '/auth')
    expect(reason).not.toContain('secret')
    expect(reason).not.toContain('token=t')
  })
})

describe('isLocalMode', () => {
  it('follows the host when local is not given', () => {
    expect(isLocalMode(new URL('http://localhost:3000'))).toBe(true)
    expect(isLocalMode(new URL('http://127.0.0.1:3000'))).toBe(true)
    expect(isLocalMode(new URL('https://b.example.com'))).toBe(false)
    expect(isLocalMode(undefined)).toBe(false)
  })

  it('takes local when it is given, either way', () => {
    expect(isLocalMode(new URL('http://host.docker.internal:3000'), true)).toBe(true)
    expect(isLocalMode(new URL('http://localhost:3000'), false)).toBe(false)
    expect(isLocalMode(undefined, true)).toBe(true)
  })
})

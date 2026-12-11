import { startAuthentication } from '@simplewebauthn/browser'
import { startRegistration } from '@simplewebauthn/browser'
import { beforeEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { type Mock } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import { createAuthClient } from '../../src/client/createAuthClient'
import { AuthError } from '../../src/lib/errors'
import { AUTH_URL } from '../helpers/mock-auth-server'
import { type FetchCall } from '../helpers/mock-auth-server'
import { FUTURE_EXP } from '../helpers/mock-auth-server'
import { jsonResponse } from '../helpers/mock-auth-server'
import { makeJwt } from '../helpers/mock-auth-server'
import { mockAuthServer } from '../helpers/mock-auth-server'

// Passkey delegates through the underlying client, which runs the browser
// ceremony; mock it so this suite stays backend-free.
vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: vi.fn(),
  startAuthentication: vi.fn(),
  WebAuthnError: class WebAuthnError extends Error {
    code: string
    constructor(opts: { code: string; message?: string }) {
      super(opts.message ?? opts.code)
      this.name = 'WebAuthnError'
      this.code = opts.code
    }
  },
}))

const mockStartRegistration = startRegistration as Mock
const mockStartAuthentication = startAuthentication as Mock

function makeClient(fetchImpl: Mock) {
  return createAuthClient({
    baseURL: AUTH_URL,
    fetch: fetchImpl as unknown as typeof fetch,
    // The node test env has no window, so fetchOnInit is a no-op anyway; explicit here.
    fetchOnInit: false,
  })
}

describe('createAuthClient (better-auth idiom)', () => {
  test('requires a baseURL', () => {
    expect(() => createAuthClient({})).toThrow('createAuthClient requires a baseURL (or url).')
  })

  test('locale reaches the requests, as X-AmplifyGen3-Locale', async () => {
    const fetchImpl = mockAuthServer({
      '/sign-in/email': () => jsonResponse({ code: 'INVALID_EMAIL_OR_PASSWORD', message: 'x' }, 401),
    })
    const client = createAuthClient({
      baseURL: AUTH_URL,
      fetch: fetchImpl as unknown as typeof fetch,
      fetchOnInit: false,
      locale: 'ja',
    })
    await client.signIn.email({ email: 'a@example.com', password: 'wrong-password' })
    const [, init] = fetchImpl.mock.calls[0] as FetchCall
    expect(new Headers(init?.headers).get('X-AmplifyGen3-Locale')).toBe('ja')
  })

  test('a per-call locale header, in any letter case, replaces the configured locale and is sent once', async () => {
    for (const name of ['X-AmplifyGen3-Locale', 'x-amplifygen3-locale', 'X-AMPLIFYGEN3-LOCALE']) {
      const fetchImpl = mockAuthServer({ '/methods': () => jsonResponse({}) })
      const client = createAuthClient({
        baseURL: AUTH_URL,
        fetch: fetchImpl as unknown as typeof fetch,
        fetchOnInit: false,
        crossTabSync: false,
        locale: 'es',
      })
      await client.$fetch('/methods', { headers: { [name]: 'zh' } })
      const [, init] = fetchImpl.mock.calls[0] as FetchCall
      expect(new Headers(init?.headers).get('X-AmplifyGen3-Locale'), name).toBe('zh')
    }
  })

  test('signIn.email hits /sign-in/email then /token', async () => {
    const token = makeJwt({ sub: 'u1', email: 'a@example.com', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({
      '/sign-in/email': () => jsonResponse({}),
      '/get-session': () => jsonResponse({ session: { id: 's-1' }, user: { id: 'u1', email: 'a@example.com' } }),
      '/token': () => jsonResponse({ token }),
    })

    const { data, error } = await makeClient(fetchImpl).signIn.email({
      email: 'a@example.com',
      password: 'pw-12345678',
    })

    expect(error).toBeNull()
    expect(data.session?.access_token).toBe(token)
    expect((fetchImpl.mock.calls as FetchCall[]).map(([u]) => String(u))).toEqual([
      `${AUTH_URL}/sign-in/email`,
      `${AUTH_URL}/get-session`,
      `${AUTH_URL}/token`,
    ])
  })

  test('signUp.email hits /sign-up/email', async () => {
    const fetchImpl = mockAuthServer({
      '/sign-up/email': () => jsonResponse({}),
      '/token': () => jsonResponse({ token: makeJwt({ sub: 'u2', exp: FUTURE_EXP }) }),
    })

    const { data, error } = await makeClient(fetchImpl).signUp.email({
      email: 'b@example.com',
      password: 'pw-12345678',
      name: 'B',
    })

    expect(error).toBeNull()
    expect(data.user?.id).toBe('u2')
    expect(JSON.parse((fetchImpl.mock.calls[0] as FetchCall)[1].body).name).toBe('B')
  })

  test('signUp.email forwards callbackURL, where the emailed verification link sends the user', async () => {
    const fetchImpl = mockAuthServer({
      '/sign-up/email': () => jsonResponse({}),
      '/token': () => jsonResponse({ token: makeJwt({ sub: 'u2', exp: FUTURE_EXP }) }),
    })

    await makeClient(fetchImpl).signUp.email({
      email: 'b@example.com',
      password: 'pw-12345678',
      callbackURL: 'https://app.example/verified',
    })

    expect(JSON.parse((fetchImpl.mock.calls[0] as FetchCall)[1].body).callbackURL).toBe(
      'https://app.example/verified'
    )
  })

  test('getSession reads the session', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })

    const { data } = await makeClient(fetchImpl).getSession()

    expect(data.session?.access_token).toBe(token)
  })

  test('refetch takes the user from /get-session, timestamps included', async () => {
    const fetchImpl = mockAuthServer({
      '/token': () => jsonResponse({ token: makeJwt({ sub: 'u1', exp: FUTURE_EXP }) }),
      '/get-session': () =>
        jsonResponse({
          session: { id: 's1', userId: 'u1' },
          user: {
            id: 'u1',
            email: 'a@example.com',
            createdAt: '2026-09-01T00:00:00.000Z',
            updatedAt: '2026-09-02T00:00:00.000Z',
          },
        }),
    })

    const state = await makeClient(fetchImpl).refetch()

    expect(state.data?.user.email).toBe('a@example.com')
    expect(state.data?.user.createdAt).toBe('2026-09-01T00:00:00.000Z')
  })

  test('token mints a JWT from the cookie via /token', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token }) })

    const { data, error } = await makeClient(fetchImpl).token()

    expect(error).toBeNull()
    expect(data?.token).toBe(token)
  })

  test('token is a plain mint: it does not cache a session', async () => {
    const minted = makeJwt({ sub: 'u1', exp: FUTURE_EXP, jti: 'minted' })
    const later = makeJwt({ sub: 'u1', exp: FUTURE_EXP, jti: 'later' })
    const tokens = [minted, later]
    const fetchImpl = mockAuthServer({ '/token': () => jsonResponse({ token: tokens.shift() }) })
    const client = makeClient(fetchImpl)

    await client.token()
    const { data } = await client.getSession()

    // Had token() saved a session, getSession would serve that cached JWT.
    expect(data.session?.access_token).toBe(later)
  })

  test('jwks returns the key set from /jwks', async () => {
    const keys = [{ kty: 'OKP', crv: 'Ed25519', kid: 'k1', x: 'abc' }]
    const fetchImpl = mockAuthServer({ '/jwks': () => jsonResponse({ keys }) })

    const { data, error } = await makeClient(fetchImpl).jwks()

    expect(error).toBeNull()
    expect(data?.keys).toEqual(keys)
  })

  test('signOut hits /sign-out', async () => {
    const fetchImpl = mockAuthServer({
      '/token': () => jsonResponse({ token: makeJwt({ sub: 'u1', exp: FUTURE_EXP }) }),
      '/sign-out': () => jsonResponse({}),
    })
    const client = makeClient(fetchImpl)
    await client.getSession()

    const { error } = await client.signOut()

    expect(error).toBeNull()
    expect(
      (fetchImpl.mock.calls as FetchCall[]).some(([u]) => String(u) === `${AUTH_URL}/sign-out`)
    ).toBe(true)
  })

  describe('$fetch passthrough', () => {
    test("sends credentials: 'include' and hits the given path", async () => {
      const fetchImpl = mockAuthServer({ '/health': () => jsonResponse({ ok: true }) })

      const body = await makeClient(fetchImpl).$fetch('/health')

      expect(body).toEqual({ ok: true })
      const [url, init] = fetchImpl.mock.calls[0] as FetchCall
      expect(String(url)).toBe(`${AUTH_URL}/health`)
      expect(init.credentials).toBe('include')
    })

    test('supports a POST body', async () => {
      const fetchImpl = mockAuthServer({ '/custom': () => jsonResponse({ ok: true }) })

      await makeClient(fetchImpl).$fetch('/custom', { method: 'POST', body: { hello: 'world' } })

      const [, init] = fetchImpl.mock.calls[0] as FetchCall
      expect(init.method).toBe('POST')
      expect(JSON.parse(init.body)).toEqual({ hello: 'world' })
    })

    test('returns ISO strings, matching BackendAuthClient._request and the old transport', async () => {
      // Upstream revives ISO-8601 into Dates. The passthrough this client exposes is
      // documented to have the same semantics as BackendAuthClient._request, and the
      // pre-better-auth transport used native JSON.parse, so strings are what both
      // the sibling passthrough and the previous behaviour return.
      const createdAt = '2026-09-25T10:11:12.000Z'
      const fetchImpl = mockAuthServer({
        '/list-sessions': () => jsonResponse([{ id: 's1', createdAt }]),
      })

      const body = (await makeClient(fetchImpl).$fetch('/list-sessions')) as Array<
        Record<string, unknown>
      >

      expect(typeof body[0].createdAt).toBe('string')
      expect(body[0].createdAt).toBe(createdAt)
    })
  })

  test('$store exposes the reactive store', () => {
    const client = makeClient(mockAuthServer({}))
    expect(typeof client.$store.get).toBe('function')
    expect(typeof client.$store.subscribe).toBe('function')
    expect(client.$store.get().isPending).toBe(true)
  })

  describe('mail-dependent account flows (delegate to the underlying client)', () => {
    test.each([
      ['requestPasswordReset', '/request-password-reset', (c: any) => c.requestPasswordReset({ email: 'a@example.com' })],
      ['resetPassword', '/reset-password', (c: any) => c.resetPassword({ token: 't', newPassword: 'pw-12345678' })],
      ['resendVerificationEmail', '/send-verification-email', (c: any) => c.resendVerificationEmail({ email: 'a@example.com' })],
      ['changeEmail', '/change-email', (c: any) => c.changeEmail({ newEmail: 'new@example.com' })],
    ])('%s POSTs to %s and returns { data, error }', async (_label, path, call) => {
      const fetchImpl = mockAuthServer({ [path]: () => jsonResponse({ status: true }) })
      const { data, error } = await call(makeClient(fetchImpl))
      expect(error).toBeNull()
      expect(data).toEqual({ status: true })
      const [url, init] = fetchImpl.mock.calls[0] as FetchCall
      expect(String(url)).toBe(`${AUTH_URL}${path}`)
      expect(init.method).toBe('POST')
      expect(init.credentials).toBe('include')
    })

    test('a non-2xx response resolves to { data: null, error } rather than throwing', async () => {
      const fetchImpl = mockAuthServer({
        '/reset-password': () => jsonResponse({ message: 'Invalid token' }, 400),
      })
      const { data, error } = await makeClient(fetchImpl).resetPassword({
        token: 'bad',
        newPassword: 'pw-12345678',
      })
      expect(data).toBeNull()
      expect(error?.status).toBe(400)
    })
  })

  describe('passwordless (email OTP + magic link)', () => {
    test('signIn.magicLink POSTs to /sign-in/magic-link', async () => {
      const fetchImpl = mockAuthServer({
        '/sign-in/magic-link': () => jsonResponse({ status: true }),
      })
      const { data, error } = await makeClient(fetchImpl).signIn.magicLink({ email: 'a@example.com' })
      expect(error).toBeNull()
      expect(data).toEqual({ status: true })
      expect(String((fetchImpl.mock.calls[0] as FetchCall)[0])).toBe(
        `${AUTH_URL}/sign-in/magic-link`
      )
    })

    test('emailOtp.sendVerificationOtp POSTs to /email-otp/send-verification-otp (type sign-in)', async () => {
      const fetchImpl = mockAuthServer({
        '/email-otp/send-verification-otp': () => jsonResponse({ success: true }),
      })
      const { data, error } = await makeClient(fetchImpl).emailOtp.sendVerificationOtp({
        email: 'a@example.com',
      })
      expect(error).toBeNull()
      expect(data).toEqual({ success: true })
      expect(JSON.parse((fetchImpl.mock.calls[0] as FetchCall)[1].body)).toEqual({
        email: 'a@example.com',
        type: 'sign-in',
      })
    })

    test('signIn.emailOtp verifies then exchanges the cookie for a JWT', async () => {
      const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
      const fetchImpl = mockAuthServer({
        '/sign-in/email-otp': () => jsonResponse({}),
        '/token': () => jsonResponse({ token }),
      })
      const { data, error } = await makeClient(fetchImpl).signIn.emailOtp({
        email: 'a@example.com',
        otp: '123456',
      })
      expect(error).toBeNull()
      expect(data.session?.access_token).toBe(token)
    })
  })

  describe('plugin-gated methods throw AuthPluginNotEnabledError', () => {
    const client = () => makeClient(mockAuthServer({}))

    test.each([
      ['organization', 'organization'],
      ['admin', 'admin'],
    ])('every member of %s throws for the %s plugin', async (group, plugin) => {
      const api = (client() as any)[group]
      const members = Object.keys(api)
      expect(members.length).toBeGreaterThan(0)
      for (const member of members) {
        await expect(api[member]()).rejects.toMatchObject({
          name: 'AuthPluginNotEnabledError',
          plugin,
        })
      }
    })
  })

  describe('generic OAuth (delegates to the underlying client)', () => {
    test('signIn.oauth2 posts to /sign-in/social and returns the redirect URL', async () => {
      const fetchImpl = mockAuthServer({
        '/sign-in/social': () => jsonResponse({ url: 'https://idp.example/authorize', redirect: true }),
      })
      const { data, error } = await makeClient(fetchImpl).signIn.oauth2({
        providerId: 'cognito',
        callbackURL: '/welcome',
      })
      expect(error).toBeNull()
      expect(data).toEqual({ provider: 'cognito', url: 'https://idp.example/authorize' })
    })

    test('signIn.social posts the built-in provider to /sign-in/social and returns the redirect URL', async () => {
      const fetchImpl = mockAuthServer({
        '/sign-in/social': () => jsonResponse({ url: 'https://github.com/login/oauth/authorize', redirect: true }),
      })
      const { data, error } = await makeClient(fetchImpl).signIn.social({
        provider: 'github',
        callbackURL: '/welcome',
      })
      expect(error).toBeNull()
      expect(data).toEqual({ provider: 'github', url: 'https://github.com/login/oauth/authorize' })
      const [url, init] = fetchImpl.mock.calls[0] as FetchCall
      expect(String(url)).toBe(`${AUTH_URL}/sign-in/social`)
      expect(JSON.parse(init.body)).toEqual({ provider: 'github', callbackURL: '/welcome' })
    })

    test('signIn.social surfaces an unconfigured provider as error, not a throw', async () => {
      const fetchImpl = mockAuthServer({
        '/sign-in/social': () => jsonResponse({ code: 'PROVIDER_NOT_FOUND', message: 'Provider not found' }, 404),
      })
      const { data, error } = await makeClient(fetchImpl).signIn.social({ provider: 'github' })
      expect(data).toEqual({ provider: 'github', url: null })
      expect(error).toBeInstanceOf(AuthError)
    })

    test('linkAccount posts to /link-social and returns the redirect URL', async () => {
      const fetchImpl = mockAuthServer({
        '/link-social': () => jsonResponse({ url: 'https://idp.example/authorize?link=1', redirect: true }),
      })
      const { data, error } = await makeClient(fetchImpl).linkAccount({ provider: 'cognito' })
      expect(error).toBeNull()
      expect(data.url).toBe('https://idp.example/authorize?link=1')
    })
  })

  describe('two-factor (delegates to the underlying client)', () => {
    test('enable posts to /two-factor/enable', async () => {
      const fetchImpl = mockAuthServer({
        '/two-factor/enable': () => jsonResponse({ totpURI: 'otpauth://x', backupCodes: ['a'] }),
      })
      const { data, error } = await makeClient(fetchImpl).twoFactor.enable({ password: 'pw-12345678' })
      expect(error).toBeNull()
      expect(data?.totpURI).toBe('otpauth://x')
      expect(data?.backupCodes).toEqual(['a'])
    })

    test('verifyTotp delegates and returns the established session', async () => {
      const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
      const fetchImpl = mockAuthServer({
        '/two-factor/verify-totp': () => jsonResponse({ token }),
        '/token': () => jsonResponse({ token }),
      })
      const { data, error } = await makeClient(fetchImpl).twoFactor.verifyTotp({ code: '123456' })
      expect(error).toBeNull()
      expect(data.session?.access_token).toBe(token)
    })

    test('getMethods delegates to GET /auth/methods', async () => {
      const methods = { passkey: false, passkeyRelyingParty: null }
      const fetchImpl = mockAuthServer({ '/methods': () => jsonResponse(methods) })
      expect((await makeClient(fetchImpl).getMethods()).data).toEqual(methods)
    })

    test('signIn.email reports a pending second factor instead of an error', async () => {
      const fetchImpl = mockAuthServer({
        '/sign-in/email': () => jsonResponse({ twoFactorRedirect: true, twoFactorMethods: ['totp'] }),
      })
      const { data, error } = await makeClient(fetchImpl).signIn.email({ email: 'a@example.com', password: 'pw-12345678' })
      expect(error).toBeNull()
      expect(data).toMatchObject({ session: null, twoFactorRedirect: true, twoFactorMethods: ['totp'] })
    })

    test('sendOtp and verifyOtp delegate to the emailed-code routes', async () => {
      const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
      const fetchImpl = mockAuthServer({
        '/two-factor/send-otp': () => jsonResponse({ status: true }),
        '/two-factor/verify-otp': () => jsonResponse({ token }),
        '/token': () => jsonResponse({ token }),
      })
      const c = makeClient(fetchImpl)
      expect((await c.twoFactor.sendOtp()).data?.status).toBe(true)
      const { data, error } = await c.twoFactor.verifyOtp({ code: '654321' })
      expect(error).toBeNull()
      expect(data.session?.access_token).toBe(token)
    })
  })

  describe('passkey (delegates to the underlying client)', () => {
    beforeEach(() => {
      mockStartRegistration.mockReset()
      mockStartAuthentication.mockReset()
    })

    test('signIn.passkey runs the assertion ceremony and returns the session', async () => {
      const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
      mockStartAuthentication.mockResolvedValue({ id: 'cred-1', type: 'public-key', response: {} })
      const fetchImpl = mockAuthServer({
        '/passkey/generate-authenticate-options': () => jsonResponse({ challenge: 'c' }),
        '/passkey/verify-authentication': () => jsonResponse({ token }),
        '/token': () => jsonResponse({ token }),
      })
      const { data, error } = await makeClient(fetchImpl).signIn.passkey()
      expect(error).toBeNull()
      expect(data.session?.access_token).toBe(token)
    })

    test('passkey.addPasskey runs the attestation ceremony and returns the new passkey', async () => {
      mockStartRegistration.mockResolvedValue({ id: 'cred-1', type: 'public-key', response: {} })
      const fetchImpl = mockAuthServer({
        '/passkey/generate-register-options': () => jsonResponse({ challenge: 'c' }),
        '/passkey/verify-registration': () => jsonResponse({ id: 'pk-1' }),
      })
      const { data, error } = await makeClient(fetchImpl).passkey.addPasskey({ name: 'Laptop' })
      expect(error).toBeNull()
      expect(data).toMatchObject({ id: 'pk-1' })
    })

    test('passkey.listUserPasskeys, updatePasskey and deletePasskey reach their routes', async () => {
      const fetchImpl = mockAuthServer({
        '/passkey/list-user-passkeys': () => jsonResponse([{ id: 'pk-1' }]),
        '/passkey/update-passkey': () => jsonResponse({ passkey: { id: 'pk-1', name: 'Phone' } }),
        '/passkey/delete-passkey': () => jsonResponse({ status: true }),
      })
      const c = makeClient(fetchImpl)
      expect((await c.passkey.listUserPasskeys()).data.passkeys[0].id).toBe('pk-1')
      expect((await c.passkey.updatePasskey({ id: 'pk-1', name: 'Phone' })).data).toMatchObject({ name: 'Phone' })
      expect((await c.passkey.deletePasskey({ id: 'pk-1' })).data?.status).toBe(true)
    })
  })

  describe('linked accounts (delegates to the underlying client)', () => {
    test('listAccounts hits /list-accounts', async () => {
      const fetchImpl = mockAuthServer({
        '/list-accounts': () => jsonResponse([{ id: 'a1', providerId: 'credential', accountId: 'u1' }]),
      })
      const { data, error } = await makeClient(fetchImpl).listAccounts()
      expect(error).toBeNull()
      expect(data.accounts[0]).toMatchObject({ id: 'a1', providerId: 'credential' })
    })

    test('unlinkAccount posts accountId to /unlink-account', async () => {
      const fetchImpl = mockAuthServer({ '/unlink-account': () => jsonResponse({ status: true }) })
      const { data, error } = await makeClient(fetchImpl).unlinkAccount({ accountId: 'a1' })
      expect(error).toBeNull()
      expect(data.success).toBe(true)
      const body = JSON.parse((fetchImpl.mock.calls[0] as FetchCall)[1].body)
      expect(body).toEqual({ accountId: 'a1' })
    })
  })

  describe('first-person account management (delegates to the underlying client)', () => {
    test('changePassword posts to /change-password', async () => {
      const fetchImpl = mockAuthServer({
        '/change-password': () => jsonResponse({ token: 'x', user: { id: 'u1' } }),
        '/token': () => jsonResponse({ token: makeJwt({ sub: 'u1', exp: FUTURE_EXP }) }),
      })
      const { error } = await makeClient(fetchImpl).changePassword({
        currentPassword: 'old-pw-12345678',
        newPassword: 'new-pw-12345678',
      })
      expect(error).toBeNull()
      expect(String((fetchImpl.mock.calls[0] as FetchCall)[0])).toBe(`${AUTH_URL}/change-password`)
    })

    test('updateUser posts to /update-user', async () => {
      const fetchImpl = mockAuthServer({
        '/update-user': () => jsonResponse({ status: true }),
        '/get-session': () => jsonResponse({ user: { id: 'u1', name: 'N' } }),
        '/token': () => jsonResponse({ token: makeJwt({ sub: 'u1', exp: FUTURE_EXP }) }),
      })
      const { error } = await makeClient(fetchImpl).updateUser({ name: 'N' })
      expect(error).toBeNull()
      expect(String((fetchImpl.mock.calls[0] as FetchCall)[0])).toBe(`${AUTH_URL}/update-user`)
    })

    test('listSessions / revokeSession / revokeOtherSessions / revokeSessions reach their routes', async () => {
      const fetchImpl = mockAuthServer({
        '/list-sessions': () => jsonResponse([{ id: 's1', token: 't1', userId: 'u1' }]),
        '/revoke-session': () => jsonResponse({ status: true }),
        '/revoke-other-sessions': () => jsonResponse({ status: true }),
        '/revoke-sessions': () => jsonResponse({ status: true }),
      })
      const c = makeClient(fetchImpl)
      expect((await c.listSessions()).data.sessions[0].token).toBe('t1')
      expect((await c.revokeSession({ token: 't1' })).data.success).toBe(true)
      expect((await c.revokeOtherSessions()).data.success).toBe(true)
      expect((await c.revokeSessions()).data.success).toBe(true)
    })
  })
})

describe('hostedSignInUrl', () => {
  function keyedClient(headers?: Record<string, string>) {
    return createAuthClient({
      baseURL: AUTH_URL,
      fetch: vi.fn() as unknown as typeof fetch,
      fetchOnInit: false,
      ...(headers ? { headers } : {}),
    })
  }

  test('builds the hosted sign-in URL with the publishable key and redirect_uri, no request', () => {
    const client = keyedClient({ apikey: 'hpk_v1.abc.def' })
    const url = new URL(client.hostedSignInUrl({ redirectUri: 'https://app.example.com/after?x=1' }))
    expect(`${url.origin}${url.pathname}`).toBe(`${AUTH_URL}/ui/sign-in`)
    expect(url.searchParams.get('key')).toBe('hpk_v1.abc.def')
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.com/after?x=1')
  })

  test('targets the sign-up page on request', () => {
    const client = keyedClient({ apikey: 'hpk_v1.abc.def' })
    const url = new URL(client.hostedSignInUrl({ redirectUri: 'https://app.example.com/', page: 'sign-up' }))
    expect(url.pathname.endsWith('/auth/ui/sign-up')).toBe(true)
  })

  test('carries lang when given, and leaves it out otherwise so the page follows the browser', () => {
    const client = keyedClient({ apikey: 'hpk_v1.abc.def' })
    for (const lang of ['en', 'es', 'zh'] as const) {
      const url = new URL(client.hostedSignInUrl({ redirectUri: 'https://app.example.com/', lang }))
      expect(url.searchParams.get('lang')).toBe(lang)
    }
    const plain = new URL(client.hostedSignInUrl({ redirectUri: 'https://app.example.com/' }))
    expect(plain.searchParams.has('lang')).toBe(false)
  })

  test('refuses a lang the page does not serve', () => {
    const client = keyedClient({ apikey: 'hpk_v1.abc.def' })
    for (const lang of ['fr', 'es-CO', 'zh-CN', 'ES', '']) {
      expect(() =>
        client.hostedSignInUrl({ redirectUri: 'https://app.example.com/', lang: lang as 'en' })
      ).toThrow(AuthError)
    }
  })

  test('refuses to build a keyless or relative URL rather than one the page would reject', () => {
    expect(() => keyedClient().hostedSignInUrl({ redirectUri: 'https://app.example.com/' })).toThrow(
      AuthError
    )
    expect(() =>
      keyedClient({ apikey: 'hpk_v1.abc.def' }).hostedSignInUrl({ redirectUri: '/after' })
    ).toThrow(AuthError)
  })
})

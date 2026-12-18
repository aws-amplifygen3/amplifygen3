/**
 * @vitest-environment jsdom
 *
 * An emailed sign-in for a user with two-step verification on stops at the second factor, as a
 * password sign-in does: the emailed code (`POST /sign-in/email-otp`) answers
 * `{ twoFactorRedirect, twoFactorMethods }` with the challenge cookie, and an emailed link comes
 * back to its callback with `?error=TWO_FACTOR_REQUIRED&two_factor_methods=...`. The client reports
 * each as the two-factor step (`twoFactorRedirect: true`), never as a session or an opaque error.
 */
import { beforeEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { type Mock } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import BackendAuthClient from '../src/BackendAuthClient'
import { createAuthClient } from '../src/client/createAuthClient'
import { navigate } from '../src/lib/navigate'
import { AUTH_URL } from './helpers/mock-auth-server'
import { type FetchCall } from './helpers/mock-auth-server'
import { FUTURE_EXP } from './helpers/mock-auth-server'
import { jsonResponse } from './helpers/mock-auth-server'
import { makeJwt } from './helpers/mock-auth-server'
import { mockAuthServer } from './helpers/mock-auth-server'
import { withSetSession } from './helpers/mock-auth-server'
import { clearSessionStores } from './helpers/session-stores'
import { cookieJar } from './helpers/session-stores'

// jsdom follows no navigation and its `location.assign` cannot be spied on.
vi.mock('../src/lib/navigate', () => ({ navigate: vi.fn() }))

const KEY = 'backend-test-auth-token'
const CHALLENGE = { twoFactorRedirect: true, twoFactorMethods: ['totp'] }
const CHALLENGE_COOKIE = 'amplifygen3.two_factor=c1.sig; Path=/; HttpOnly'
const STEP = { user: null, session: null, twoFactorRedirect: true, twoFactorMethods: ['totp'] }
const SIGNED_IN_ROUTES = {
  '/two-factor/verify-totp': () => jsonResponse({ token: 't', user: { id: 'user-1' } }),
  '/get-session': () => jsonResponse({ session: { id: 's-1' }, user: { id: 'user-1' } }),
  '/token': () => jsonResponse({ token: makeJwt({ sub: 'user-1', exp: FUTURE_EXP }) }),
}

/** The paths `fetchImpl` was called with, below the auth URL. */
const pathsOf = (fetchImpl: Mock) =>
  (fetchImpl.mock.calls as FetchCall[]).map(([url]) => String(url).split('?')[0].slice(AUTH_URL.length))

const makeClient = (fetchImpl: Mock, authMode: 'cookie' | 'token' = 'cookie') =>
  new BackendAuthClient({
    url: AUTH_URL,
    fetch: fetchImpl as unknown as typeof fetch,
    storageKey: KEY,
    crossTabSync: false,
    authMode,
  })

const makeAuthClient = (fetchImpl: Mock) =>
  createAuthClient({
    baseURL: AUTH_URL,
    storageKey: KEY,
    crossTabSync: false,
    fetchOnInit: false,
    authMode: 'cookie',
    fetch: fetchImpl as unknown as typeof fetch,
  })

/** The auth events `client` emits from now on. */
function eventsOf(client: BackendAuthClient): string[] {
  const events: string[] = []
  client.onAuthStateChange((e) => {
    events.push(e)
  })
  return events
}

beforeEach(() => {
  vi.mocked(navigate).mockClear()
  clearSessionStores()
  sessionStorage.clear()
  window.history.replaceState(null, '', '/app?tab=1')
})

describe('an emailed code for a two-factor user', () => {
  test('reports the two-factor step, mints no JWT and emits no SIGNED_IN', async () => {
    const fetchImpl = mockAuthServer({ '/sign-in/email-otp': () => jsonResponse(CHALLENGE) })
    const client = makeClient(fetchImpl)
    const events = eventsOf(client)
    const { data, error } = await client.verifyOtp({ email: 'a@example.com', token: '123456' })
    expect(error).toBeNull()
    expect(data).toEqual(STEP)
    expect(pathsOf(fetchImpl)).toEqual(['/sign-in/email-otp'])
    expect(events).not.toContain('SIGNED_IN')
  })

  test('in token mode, keeps the challenge cookie the next step sends', async () => {
    const fetchImpl = mockAuthServer({ '/sign-in/email-otp': () => withSetSession(CHALLENGE, CHALLENGE_COOKIE) })
    const { data, error } = await makeClient(fetchImpl, 'token').verifyOtp({ email: 'a@example.com', token: '123456' })
    expect(error).toBeNull()
    expect(data).toEqual(STEP)
    expect(Object.keys(cookieJar(`${KEY}:session`) ?? {})).toContain('amplifygen3.two_factor')
  })

  test('in token mode, a step whose response carried no cookies is token_mode_unsupported', async () => {
    const fetchImpl = mockAuthServer({ '/sign-in/email-otp': () => jsonResponse(CHALLENGE) })
    const { data, error } = await makeClient(fetchImpl, 'token').verifyOtp({ email: 'a@example.com', token: '123456' })
    expect(data).toEqual({ user: null, session: null })
    expect(error).toMatchObject({ code: 'token_mode_unsupported' })
  })

  test('the second step then signs in and emits SIGNED_IN', async () => {
    const fetchImpl = mockAuthServer({ '/sign-in/email-otp': () => jsonResponse(CHALLENGE), ...SIGNED_IN_ROUTES })
    const client = makeClient(fetchImpl)
    const events = eventsOf(client)
    expect((await client.verifyOtp({ email: 'a@example.com', token: '123456' })).data).toEqual(STEP)
    const { error } = await client.twoFactor.verifyTotp({ code: '654321' })
    expect(error).toBeNull()
    expect(events).toContain('SIGNED_IN')
  })

  test('through createAuthClient, signIn.emailOtp reports the step too', async () => {
    const client = makeAuthClient(mockAuthServer({ '/sign-in/email-otp': () => jsonResponse(CHALLENGE) }))
    const { data, error } = await client.signIn.emailOtp({ email: 'a@example.com', otp: '123456' })
    expect(error).toBeNull()
    expect(data).toEqual(STEP)
  })

  test('a user whose only second factor is the emailed code still gets TWO_FACTOR_REQUIRES_PASSWORD', async () => {
    const fetchImpl = mockAuthServer({
      '/sign-in/email-otp': () =>
        jsonResponse(
          { code: 'TWO_FACTOR_REQUIRES_PASSWORD', message: 'This account uses two-step verification. Sign in with your password instead.' },
          403
        ),
    })
    const { data, error } = await makeClient(fetchImpl).verifyOtp({ email: 'a@example.com', token: '123456' })
    expect(data).toEqual({ user: null, session: null })
    expect(error).toMatchObject({ code: 'TWO_FACTOR_REQUIRES_PASSWORD', status: 403 })
  })
})

describe('the landing of an emailed link that stopped at the second factor', () => {
  test('in cookie mode is the two-factor step, and its markers leave the address bar', () => {
    window.history.replaceState(null, '', '/done?x=1&error=TWO_FACTOR_REQUIRED&two_factor_methods=totp#top')
    const client = makeClient(mockAuthServer({}))
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/done?x=1#top')
    expect(client.getRedirectResult()).toEqual({ data: STEP, error: null })
  })

  test('is cleared once the second step signs the page in', async () => {
    window.history.replaceState(null, '', '/done?error=TWO_FACTOR_REQUIRED&two_factor_methods=totp')
    const client = makeClient(mockAuthServer(SIGNED_IN_ROUTES))
    expect(client.getRedirectResult().data).toEqual(STEP)
    const { error } = await client.twoFactor.verifyTotp({ code: '123456' })
    expect(error).toBeNull()
    expect(client.getRedirectResult()).toEqual({ data: null, error: null })
  })

  test('with no method listed is an error that says to sign in with the password', () => {
    window.history.replaceState(null, '', '/done?error=TWO_FACTOR_REQUIRED')
    const { data, error } = makeClient(mockAuthServer({})).getRedirectResult()
    expect(data).toBeNull()
    expect(error).toMatchObject({ code: 'TWO_FACTOR_REQUIRED', status: 403 })
    expect(error?.message).toMatch(/password/)
    expect(window.location.search).toBe('')
  })

  test("in token mode is that error too: the challenge cookie is in the browser, out of the client's jar", () => {
    window.history.replaceState(null, '', '/done?error=TWO_FACTOR_REQUIRED&two_factor_methods=totp')
    const { data, error } = makeClient(mockAuthServer({}), 'token').getRedirectResult()
    expect(data).toBeNull()
    expect(error).toMatchObject({ code: 'TWO_FACTOR_REQUIRED', status: 403 })
    expect(error?.message).toMatch(/password/)
    expect(window.location.search).toBe('')
  })

  test("in token mode, at the origin's root landing, goes on to the return path carrying the error, and is read there", () => {
    // `L2RvbmU` is base64url of `/done`, the path the landing goes on to.
    window.history.replaceState(
      null,
      '',
      '/?amplifygen3_mode=token&amplifygen3_return=L2RvbmU&error=TWO_FACTOR_REQUIRED&two_factor_methods=totp'
    )
    const client = makeClient(mockAuthServer({}), 'token')
    expect(vi.mocked(navigate)).toHaveBeenCalledWith('http://localhost/done?error=TWO_FACTOR_REQUIRED')
    expect(client.getRedirectResult()).toEqual({ data: null, error: null })

    window.history.replaceState(null, '', '/done?error=TWO_FACTOR_REQUIRED')
    expect(makeClient(mockAuthServer({}), 'token').getRedirectResult().error).toMatchObject({ code: 'TWO_FACTOR_REQUIRED' })
    expect(window.location.search).toBe('')
  })

  test("is nothing on a page that did not come back from one, and another error stays for the app", () => {
    window.history.replaceState(null, '', '/done?error=access_denied')
    const client = makeClient(mockAuthServer({}))
    expect(client.getRedirectResult()).toEqual({ data: null, error: null })
    expect(window.location.search).toBe('?error=access_denied')
  })

  test('an unknown method name is not offered', () => {
    window.history.replaceState(null, '', '/done?error=TWO_FACTOR_REQUIRED&two_factor_methods=sms,totp')
    expect(makeClient(mockAuthServer({})).getRedirectResult().data?.twoFactorMethods).toEqual(['totp'])
  })

  test('through createAuthClient, getRedirectResult reads the same', () => {
    window.history.replaceState(null, '', '/done?error=TWO_FACTOR_REQUIRED&two_factor_methods=totp')
    expect(makeAuthClient(mockAuthServer({})).getRedirectResult?.()).toEqual({ data: STEP, error: null })
  })

  test('every client created on the page reports it, though the first took the markers', () => {
    window.history.replaceState(null, '', '/done?error=TWO_FACTOR_REQUIRED&two_factor_methods=totp')
    const first = makeClient(mockAuthServer({}))
    expect(window.location.search).toBe('')
    const second = makeClient(mockAuthServer({}))
    expect(first.getRedirectResult()).toEqual({ data: STEP, error: null })
    expect(second.getRedirectResult()).toEqual({ data: STEP, error: null })
  })

  test('once a client on the page signs in to the backend, no client of it reports it any more', async () => {
    window.history.replaceState(null, '', '/signed?error=TWO_FACTOR_REQUIRED&two_factor_methods=totp')
    const other = makeClient(mockAuthServer({}))
    const elsewhere = new BackendAuthClient({
      url: 'https://other-backend.example.com/auth',
      fetch: mockAuthServer({}) as unknown as typeof fetch,
      crossTabSync: false,
      authMode: 'cookie',
    })
    const client = makeClient(mockAuthServer(SIGNED_IN_ROUTES))
    expect((await client.twoFactor.verifyTotp({ code: '123456' })).error).toBeNull()
    expect(other.getRedirectResult()).toEqual({ data: null, error: null })
    expect(makeClient(mockAuthServer({})).getRedirectResult()).toEqual({ data: null, error: null })
    expect(elsewhere.getRedirectResult(), "another backend's client still has its step").toEqual({ data: STEP, error: null })
  })

  test('a landing whose markers the address bar kept is the same landing to every client', () => {
    window.history.replaceState(null, '', '/kept?error=TWO_FACTOR_REQUIRED&two_factor_methods=totp')
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {
      throw new Error('refused')
    })
    try {
      const first = makeClient(mockAuthServer({}))
      const second = makeClient(mockAuthServer({}))
      expect(first.getRedirectResult()).toEqual({ data: STEP, error: null })
      expect(second.getRedirectResult()).toEqual({ data: STEP, error: null })
    } finally {
      replace.mockRestore()
    }
  })

  test('a client created after the page moved on reports nothing', () => {
    window.history.replaceState(null, '', '/moved?error=TWO_FACTOR_REQUIRED&two_factor_methods=totp')
    expect(makeClient(mockAuthServer({})).getRedirectResult().data).toEqual(STEP)
    window.history.pushState(null, '', '/elsewhere')
    expect(makeClient(mockAuthServer({})).getRedirectResult()).toEqual({ data: null, error: null })
  })
})

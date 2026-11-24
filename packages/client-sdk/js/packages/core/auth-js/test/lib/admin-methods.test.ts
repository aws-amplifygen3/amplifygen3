import { describe } from 'vitest'
import { expect } from 'vitest'
import { expectTypeOf } from 'vitest'
import { test } from 'vitest'

import { createAuthClient } from '../../src/client/createAuthClient'
import { BETTER_AUTH_ADMIN_ALIASES } from '../../src/lib/admin-methods'
import { SERVER_ADMIN_METHODS } from '../../src/lib/admin-methods'
import { type ServerAdminMethod } from '../../src/lib/admin-methods'
import { AuthPluginNotEnabledError } from '../../src/lib/errors'
import { createServerAdmin } from '../../src/server'
import { type ServerAdmin } from '../../src/server'
import { AUTH_URL } from '../helpers/mock-auth-server'
import { mockAuthServer } from '../helpers/mock-auth-server'

describe('SERVER_ADMIN_METHODS', () => {
  test('names exactly the ServerAdmin methods (type level)', () => {
    expectTypeOf<ServerAdminMethod>().toEqualTypeOf<keyof ServerAdmin>()
  })

  test('names exactly the methods createServerAdmin returns', () => {
    const admin = createServerAdmin({ baseUrl: 'http://localhost:4000/auth' })
    expect(Object.keys(admin).sort()).toEqual([...SERVER_ADMIN_METHODS].sort())
  })
})

describe("the browser client's admin stub", () => {
  const admin = () =>
    createAuthClient({ baseURL: AUTH_URL, fetch: mockAuthServer({}) as unknown as typeof fetch })
      .admin

  test('has every ServerAdmin method and the better-auth aliases, and nothing else', () => {
    expect(Object.keys(admin()).sort()).toEqual(
      [...SERVER_ADMIN_METHODS, ...BETTER_AUTH_ADMIN_ALIASES].sort()
    )
  })

  test.each([...SERVER_ADMIN_METHODS])(
    'admin.%s rejects with AuthPluginNotEnabledError for the admin plugin',
    async (method) => {
      const call = admin()[method]
      expect(typeof call).toBe('function')
      const result = call({})
      await expect(result).rejects.toBeInstanceOf(AuthPluginNotEnabledError)
      await expect(result).rejects.toMatchObject({ plugin: 'admin' })
      await expect(result).rejects.toThrow(new RegExp(`^admin\\.${method} `))
    }
  )
})

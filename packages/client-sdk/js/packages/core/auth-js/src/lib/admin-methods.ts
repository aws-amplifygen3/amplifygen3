/**
 * Every method `createServerAdmin` (`/server`) offers, in one browser-safe list. The browser
 * client's `admin` group is built from it, so each server admin method a caller tries on the
 * browser client throws `AuthPluginNotEnabledError` rather than being `undefined`.
 * `test/lib/admin-methods.test.ts` fails when it and `ServerAdmin` drift apart.
 */
export const SERVER_ADMIN_METHODS = [
  'createUser',
  'listUsers',
  'getUser',
  'updateUser',
  'deleteUser',
  'setUserPassword',
  'listSessions',
  'listUserSessions',
  'revokeUserSessions',
  'revokeSession',
  'banUser',
  'unbanUser',
] as const

/** The name of a `ServerAdmin` method. */
export type ServerAdminMethod = (typeof SERVER_ADMIN_METHODS)[number]

/**
 * The upstream better-auth admin client's names that `ServerAdmin` spells differently, kept on
 * the browser stub so better-auth-idiom code gets the same diagnostic.
 */
export const BETTER_AUTH_ADMIN_ALIASES = ['setRole', 'removeUser', 'impersonateUser'] as const

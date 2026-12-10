import { createDatabaseConnector } from '@aws-amplifygen3/db-js'
import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'

const db = createDatabaseConnector()

// A client created on first use, for a module that cannot await at its top level.
let orm: Promise<ReturnType<typeof drizzle>> | undefined

export function getOrm() {
  orm ??= db
    .pgConfig()
    .then((config) => drizzle({ client: new pg.Pool(config) }))
    .catch((error: unknown) => {
      orm = undefined
      throw error
    })
  return orm
}

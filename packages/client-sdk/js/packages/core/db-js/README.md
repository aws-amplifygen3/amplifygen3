# `@aws-amplifygen3/db-js`

Short-lived Postgres credentials for one branch of your backend, so server-side code can connect to the
branch's database with `pg`, postgres.js, or an ORM built on them.

The connector connects to a deployed branch through its Postgres relay (see
[Through the Postgres relay](#through-the-postgres-relay)): it returns the relay's host and port,
the branch's database name, the user and a short-lived AWS Sign-In access token, minted with your
AWS credentials, to use as the password. Under `aws amplifygen3 local run`, the same code connects
to the local development stack's database (see
[A local development stack](#a-local-development-stack)).

**Server-side only.** It needs AWS credentials, and the token it returns is a database password.
Never ship it to a browser.

## What the database connection is

- **The token opens new connections until it expires (at most an hour); open sessions outlive
  it.** One token serves
  every connection a pool opens in that window, and the connector mints a new one shortly before
  it expires.
- **It is owner-level access.** The login role owns the tables your deployments create and
  bypasses row-level security, even on a table that sets `FORCE ROW LEVEL SECURITY`, so do not
  rely on a policy to limit what it reads or writes. Treat the token like a `service_role` request.
- **TLS is required.** Verify the server certificate (`ssl: { rejectUnauthorized: true }` in
  `pg`, `ssl: 'verify-full'` in postgres.js); Node's default trust store validates it. The
  driver configs below set this. A local development stack is the one exception (see
  [A local development stack](#a-local-development-stack)): it serves no TLS, and the configs set
  `ssl: false` for it.
- **Use it for queries, not schema changes.** Your backend's deployments apply your schema, so
  do not let an ORM change it: no `prisma migrate`, `drizzle-kit push` or
  `migrate`, TypeORM `synchronize` or `migrationsRun`, or Sequelize `sync()`.

## Requirements

- Node >= 22.12.
- The signing principal needs `signin:CreateOAuth2Token`, and `amplifygen3:Connect` on the branch.
- The runtime needs the branch's relay connection in its environment, which the backend's
  deployment sets for the app (see [Through the Postgres relay](#through-the-postgres-relay)).
- The backend and the branch must both be `AVAILABLE`. A paused backend has no database; resume
  it first.

## Usage

The connector addresses the branch by its branch ARN,
`arn:aws:amplifygen3:<region>:<account>:app/<app>/environment/<environment>/branch/<branch>`,
read from the `AMPLIFY_BACKEND_BRANCH_ARN` environment variable:

```ts
import pg from 'pg'
import { createDatabaseConnector } from '@aws-amplifygen3/db-js'

const db = createDatabaseConnector()

const pool = new pg.Pool(await db.pgConfig())
```

Or pass it, and any other option, explicitly. An option you pass wins over the variable:

```ts
import { fromIni } from '@aws-sdk/credential-providers'
import { createDatabaseConnector } from '@aws-amplifygen3/db-js'

const db = createDatabaseConnector({
  branchArn: 'arn:aws:amplifygen3:us-east-1:111122223333:app/my-app/environment/main/branch/main',
  // Optional: defaults to the Node default credential chain.
  awsCredentialsProvider: fromIni({ profile: 'my-app' }),
})
```

- `db.pgConfig()` resolves to a node-postgres pool config. Its `password` is a function the driver
  calls for each new connection, so every connection gets a valid token.
- `db.postgresJsOptions()` is the same for postgres.js.
- `db.credentials()` resolves to `{ host, port, user, database, password, expiresAt }`, for
  anything else.

All three share one cached token, and concurrent callers share one call. The two configs
resolve once the first token is minted.

`backendBranchArn` is deprecated; pass `branchArn`. Either takes a branch ARN only: the older backend
branch ARN (`.../backend-branch/<id>_<name>`) is refused when the connector is created.

### Through the Postgres relay

The connector reaches a deployed branch only through the relay, from the connection the backend's
deployment sets in your runtime's environment. Every one of these must be set, or
`createDatabaseConnector()` throws; there is no direct connection with an RDS IAM token. They
describe the branch `AMPLIFY_BACKEND_BRANCH_ARN` names, so the connector also throws if you pass
another `branchArn`. Do not use these names for anything else:

| Variable                | What it is                    |
| ----------------------- | ----------------------------- |
| `AMPLIFY_DATABASE_HOST` | The relay host for the branch |
| `AMPLIFY_DATABASE_PORT` | The relay port                |
| `AMPLIFY_DATABASE_NAME` | The branch's database name    |

The password is an AWS Sign-In access token from `CreateOAuth2TokenWithIAM`, minted with your AWS
credentials, and the user is `amplify_admin`. The token is for `amplifygen3.amazonaws.com`, from
`https://<region>.oauth.signin.aws` in the branch ARN's region, and the request is signed for that
region, also when the overrides below are set: AWS Sign-In refuses a request signed for another
region than its endpoint's, so an override endpoint must be in the branch's region. The
connector mints the next token shortly before one expires.

A non-production backend may also set both of these, which replace that audience and endpoint.
Setting only one throws, and so does setting either without the connection above:

| Variable                           | What it is                                        |
| ---------------------------------- | ------------------------------------------------- |
| `AMPLIFY_DATABASE_SIGNIN_RESOURCE` | The service principal the access token is for     |
| `AMPLIFY_DATABASE_SIGNIN_ENDPOINT` | The AWS Sign-In API endpoint the token comes from |

Outside the `aws` partition there is no default, so both are required there.

### A local development stack

Under `aws amplifygen3 local run`, the code above runs unchanged. The connector finds the local
development stack the way the backend client does, from `AMPLIFY_BACKEND_URL`, which `local run`
sets for your app. When that URL's host is a loopback host (`localhost`, `*.localhost`,
`127.0.0.0/8`, `::1`, `0.0.0.0`) and no branch is set, the connector asks the stack for its
database connection once, then connects to Postgres on the same host with the stack's password and
no TLS. It makes no AWS call.

- **A dev server started by hand** needs `AMPLIFY_BACKEND_URL` in its environment, or the URL
  passed as `backendUrl` where your framework keeps `.env` values out of `process.env`, as Vite
  does. A deployed backend's URL is not used, so the same code connects to the branch in a
  deployment:

  ```ts
  const db = createDatabaseConnector({ backendUrl: env.AMPLIFY_BACKEND_URL })
  ```

- **An app in a container** reaches the stack at a host that is not loopback, such as
  `http://host.docker.internal:<port>` under Docker Desktop. Pass `local: true` with it, as you do
  for the backend client. `local: false` turns detection off.
- **One kind at a time.** Given both a branch and a local development stack, by any mix of
  options and variables, `createDatabaseConnector()` throws rather than pick one. The relay
  variables count as a branch. So a deployment never connects to a local stack whose URL is baked
  into its bundle.
- **An older stack has no database connection route.** The connector then rejects with
  `LocalBackendOutdated`. Update `aws amplifygen3`, then run `aws amplifygen3 local run` to pull
  the current release.
- The password does not expire, so `credentials().expiresAt` is the latest date a `Date` holds.
  Each connector asks the stack once and keeps the answer, so restart your app after you restart
  the stack: its port can change.

### Pool defaults

Every non-production branch of a backend shares one database cluster and its connection limit,
so the configs keep pools small:

| Setting                                          | Default | Why                                                    |
| ------------------------------------------------ | ------- | ------------------------------------------------------ |
| `max`                                            | 5       | Per process. In Lambda, 1 or 2 per instance is enough. |
| `idleTimeoutMillis` (postgres.js `idle_timeout`) | 30 s    | Give idle connections back to the shared limit.        |
| `connectionTimeoutMillis` (`connect_timeout`)    | 15 s    | The first login after an idle period can take seconds. |

Override any of them by spreading: `new pg.Pool({ ...(await db.pgConfig()), max: 20 })`.

## Drivers and ORMs

Each recipe uses the `db` connector from Usage. ORMs run on a driver, so they take the driver
config.

**postgres.js:**

```ts
import postgres from 'postgres'

const sql = postgres(await db.postgresJsOptions())
```

**Drizzle**, over node-postgres or postgres.js:

```ts
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'

const orm = drizzle({ client: new pg.Pool(await db.pgConfig()) })
```

```ts
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'

const orm = drizzle({ client: postgres(await db.postgresJsOptions()) })
```

**Prisma**, through its node-postgres driver adapter `@prisma/adapter-pg`. Without an adapter,
Prisma connects with a fixed URL, and a token in a URL stops opening connections once it
expires.

```ts
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client'

const prisma = new PrismaClient({ adapter: new PrismaPg(await db.pgConfig()) })
```

**Kysely:**

```ts
import pg from 'pg'
import { Kysely, PostgresDialect } from 'kysely'

const kysely = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: new pg.Pool(await db.pgConfig()) }),
})
```

**TypeORM** takes the same values under its own option names:

```ts
import { DataSource } from 'typeorm'

const config = await db.pgConfig()
const dataSource = new DataSource({
  type: 'postgres',
  host: config.host,
  port: config.port,
  username: config.user,
  database: config.database,
  password: config.password,
  ssl: config.ssl,
  poolSize: config.max,
  connectTimeoutMS: config.connectionTimeoutMillis,
  extra: { idleTimeoutMillis: config.idleTimeoutMillis },
  entities: [
    /* your entities */
  ],
})
```

**Sequelize** passes the driver a string password, so a `beforeConnect` hook sets a current token
for each new connection (install `pg` and `pg-hstore`, Sequelize's Postgres dialect):

```ts
import { Sequelize } from 'sequelize'

const config = await db.pgConfig()
const sequelize = new Sequelize({
  dialect: 'postgres',
  host: config.host,
  port: config.port,
  username: config.user,
  database: config.database,
  dialectOptions: { ssl: config.ssl, connectionTimeoutMillis: config.connectionTimeoutMillis },
  pool: { max: config.max, idle: config.idleTimeoutMillis },
  hooks: {
    beforeConnect: async (connection) => {
      connection.password = await config.password()
    },
  },
})
```

**Knex** takes the config as its `connection`; the pool settings go to Knex's own pool, with
`min: 0` so idle connections close:

```ts
import knex from 'knex'

const { max, idleTimeoutMillis, ...connection } = await db.pgConfig()
const query = knex({ client: 'pg', connection, pool: { min: 0, max, idleTimeoutMillis } })
```

## Coming from Neon

Neon's serverless driver (`@neondatabase/serverless`) sends each query over HTTP with a fixed
connection string. Here a connection is a Postgres connection over TLS whose password is a
short-lived token, so use a driver that opens connections, `pg` or postgres.js, and give it the
connector's config:

| With Neon                                     | Here                                                                              |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| `` neon(url)`select ...` `` (tagged template) | postgres.js: `` postgres(await db.postgresJsOptions())`select ...` ``             |
| `sql.transaction([...])`                      | postgres.js `sql.begin(async (sql) => ...)`, or `BEGIN`/`COMMIT` on a `pg` client |
| Drizzle `drizzle-orm/neon-http`               | Drizzle `drizzle-orm/node-postgres` or `drizzle-orm/postgres-js` (above)          |
| Prisma `@prisma/adapter-neon`                 | Prisma `@prisma/adapter-pg` (above)                                               |
| Kysely over a Neon dialect                    | Kysely `PostgresDialect` over `pg` (above)                                        |
| `DATABASE_URL`                                | No URL: the deployment sets the connection (see [Usage](#usage))                  |

**The config is async.** Neon's client is built synchronously from a URL, often in a module that
creates it lazily on first use. `pgConfig()` and `postgresJsOptions()` return promises, since the
first call mints a token. In an ES module, top-level `await` keeps the module shape (the recipes
above). Where a module cannot await, keep the promise of the client and await it where you query;
drop a failed one so the next call tries again:

```ts
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'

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

// const rows = await (await getOrm()).select().from(users)
```

Create the pool once per process, not per request: each pool holds connections against the
branch's connection limit (see [Pool defaults](#pool-defaults)).

## Errors

A failed or refused call rejects with `DatabaseConnectorError`, which carries the service's wire `errorType`,
the HTTP `status`, and the server's message. When the service answered with an `x-amzn-requestid` header, the
error also carries it as `requestId` and the message ends with it; quote it when you report a failure.

| `errorType`             | Meaning                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `AccessDeniedException` | The principal lacks `signin:CreateOAuth2Token`.                                                     |
| `invalid_target`        | AWS Sign-In does not know the token's audience (an override that names no relay).                   |
| `ThrottlingException`   | Too many token requests; retried before it surfaces.                                                |
| `InvalidResponse`       | A 2xx response without the expected fields.                                                         |
| `RequestFailed`         | No response: a network failure, or AWS credentials could not be resolved (`cause` holds the error). |
| `LocalBackendOutdated`  | A local development stack older than this SDK, with no database connection route.                   |
| `LocalBackendRefused`   | A local development stack refused the request; the message is the stack's own.                      |

The relay checks `amplifygen3:Connect` on the branch, and that the branch and its backend are
`AVAILABLE`, when a connection opens: the driver reports that refusal, not the connector.

A branch database created before the backend's per-branch login roles existed fails at login
even with a valid token.

# @aws-amplifygen3/nodejs-server-runtime

Shared server runtime for the Amplify hosting adapters. It boots a framework's
Node.js server inside Amplify compute and manages its lifecycle: binding the
listen address, waiting for readiness, and shutting down cleanly on `SIGTERM`.

The adapters depend on this package and bundle it into the compute artifacts
they emit. Applications do not install it directly.

## API

### `startProxy(config)`

Starts the framework server and installs the lifecycle handlers.

```ts
import { startProxy } from "@aws-amplifygen3/nodejs-server-runtime";

await startProxy({
  serverEntry: "./server.js",
  moduleSystem: "cjs",
  envMapping: { host: "HOSTNAME", port: "PORT" },
});
```

| Option          | Description                                                                    |
| --------------- | ------------------------------------------------------------------------------ |
| `serverEntry`   | Path to the framework's server entry, relative to the entrypoint               |
| `moduleSystem`  | `"cjs"` or `"esm"`                                                             |
| `envMapping`    | Environment variable names the framework reads the host and port from          |
| `extraEnv`      | Additional environment variables to set before loading the server              |
| `healthCheck`   | `path` (default `/`) and `timeoutMs` (default `30000`) for the readiness probe |
| `gracePeriodMs` | Time allowed for in-flight requests after `SIGTERM` (default `500`)            |
| `logPrefix`     | Prefix for lifecycle log lines (default `[server]`)                            |

The listen address comes from `AWS_LAMBDA_HTTP_ENDPOINT` and is exposed to the
server through the variables named in `envMapping`. `STARTUP_TIMEOUT_MS` and
`SHUTDOWN_GRACE_PERIOD_MS` override the readiness timeout and grace period at
runtime.

### `bundleProxyEntrypoint(options)` — `@aws-amplifygen3/nodejs-server-runtime/builder`

Build-time helper used by the adapters to esbuild a compute entrypoint that
calls `startProxy`, keeping the entrypoint's module graph minimal so the server
starts listening as early as possible.

## Development

```bash
npm run build   # emits dist/esm and dist/cjs
npm test
```

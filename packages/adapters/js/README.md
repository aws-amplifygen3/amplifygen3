# AWS Amplify Gen 3 Framework Adapters

Adapters that build web applications into the deployment format AWS Amplify
hosting consumes: a `.amplify/` directory containing a deployment manifest,
compute bundles, and static assets.

## Which package do I need?

| Framework                           | Package                                                    | Wiring                                                                                    |
| ----------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Next.js 14.2+                       | [`@aws-amplifygen3/adapter-nextjs`](packages/nextjs)       | `npx @aws-amplifygen3/adapter-nextjs build`, or `adapterPath` on 16.2+                    |
| Astro 5+                            | [`@aws-amplifygen3/adapter-astro`](packages/astro)         | `adapter: amplify()` in `astro.config.mjs`                                                |
| Nuxt (Nitro)                        | [`@aws-amplifygen3/adapter-nuxt`](packages/nuxt)           | `nitro.preset` in `nuxt.config.ts`                                                        |
| SvelteKit 2 and 3                   | [`@aws-amplifygen3/adapter-sveltekit`](packages/sveltekit) | `sveltekit({ adapter })` in `vite.config.js` (3); `kit.adapter` in `svelte.config.js` (2) |
| Vite 6–8 (static or native SSR)     | [`@aws-amplifygen3/adapter-vite`](packages/vite)           | `amplify()` in the Vite config's `plugins`                                                |
| Node.js HTTP server (any framework) | [`@aws-amplifygen3/adapter-nodejs`](packages/nodejs)       | `npx @aws-amplifygen3/adapter-nodejs build`                                               |

Two supporting packages are used by the adapters and are not installed
directly by applications:

| Package                                                                    | Purpose                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`@aws-amplifygen3/deployment-manifest`](packages/deployment-manifest)     | Manifest types, JSON Schema, validator, route regex check, local emulator |
| [`@aws-amplifygen3/nodejs-server-runtime`](packages/nodejs-server-runtime) | Server startup, readiness, and graceful shutdown inside Amplify compute   |

## Output

Every adapter emits the same layout:

```
.amplify/
├── deployment-manifest.json   # routes, compute definitions, static assets, image settings
├── static/                    # files served directly
└── compute/<name>/            # one directory per server, with an index.js entrypoint
```

A static-only deployment (`adapter-vite` with no `amplify.jsonc` server and no
`ssr` option) emits no `compute/` directories and an empty compute map in the
manifest.

`deployment-manifest.json` is validated against the schema in
`packages/deployment-manifest` at build time. The same package ships a local
emulator that serves a built `.amplify/` directory for verification.

## Development

Node.js 22 or later.

```bash
npm ci
npm run build
npm test
```

`npm test` runs every package's unit and property tests, then lint, formatting,
and type checks. Integration tests scaffold real framework applications and
need network access:

```bash
npm run test:integration -w packages/astro
```

See [CONTRIBUTING.md](../../../CONTRIBUTING.md) for the pull request process and
[SECURITY.md](../../../SECURITY.md) for reporting vulnerabilities.

## License

This project is licensed under the Apache-2.0 License. See [LICENSE](LICENSE).

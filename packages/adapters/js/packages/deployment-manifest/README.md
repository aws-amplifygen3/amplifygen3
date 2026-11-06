# Amplify Deployment Spec

Types, JSON Schema, and a validator for the Amplify hosting deployment
manifest (`deployment-manifest.json`), plus a local emulator that serves a
built `.amplify/` output directory the way the hosting platform would.

Every framework adapter in this repository depends on this package to type and
validate the manifest it emits.

## What is a deployment specification

A deployment specification tells a hosting platform how to deploy an
application and how to route traffic to it afterwards. The concept is not
unique to Amplify; comparable formats include:

- Netlify: [file-based configuration](https://docs.netlify.com/build/configure-builds/file-based-configuration/),
  [redirects and rewrites](https://docs.netlify.com/manage/routing/redirects/rewrites-proxies),
  [headers](https://docs.netlify.com/manage/routing/headers/)
- Vercel: [project configuration](https://vercel.com/docs/project-configuration)
- Cloudflare Pages: [`_routes.json`](https://developers.cloudflare.com/pages/functions/routing/#create-a-_routesjson-file),
  [Wrangler configuration](https://developers.cloudflare.com/pages/functions/wrangler-configuration/)

## Usage

```ts
import {
  validateHostingManifest,
  type HostingManifest,
} from "@aws-amplifygen3/deployment-manifest";

const manifest: HostingManifest = {
  version: 1,
  routes: [
    {
      source: "^/api/.*$",
      target: { kind: "compute", computeName: "default" },
    },
    { source: "^/.*$", target: { kind: "static" } },
  ],
  compute: {
    default: {
      runtime: "NodeJs-24.x",
      directory: "compute/default",
      entrypoint: "index.js",
    },
  },
  staticAssets: "static",
};

validateHostingManifest(manifest); // throws with a readable message on schema violations
```

- `src/schema/deployment-specification.json` — the JSON Schema. This file is
  the contract; edit it directly.
- `src/types.ts` — TypeScript types generated from the schema. Regenerate with
  `npm run generate-types` after changing the schema.
- `src/validate.ts` — `validateHostingManifest`, an Ajv-backed validator.

## Regex validation

The hosting platform evaluates route and middleware matcher `source` patterns
with Rust's [fancy-regex](https://docs.rs/fancy-regex) engine, which does not
accept every pattern JavaScript's `RegExp` does. Adapters check each pattern
they emit through a separate entry point:

```ts
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";

assertValidRegex("^/api/(?<id>[^/]+)$"); // throws if fancy-regex rejects it
```

The entry point compiles a WASM build of fancy-regex synchronously on import,
so it is kept out of the package root. Bundlers must leave
`@aws-amplifygen3/deployment-manifest/regex` external: the binding loads its
`.wasm` file relative to its own location.

The Rust crate lives in `fancy-regex-wasm/`, and its wasm-pack output is
checked in under `fancy-regex-wasm/pkg/` so builds need no Rust toolchain. To
regenerate it, run `wasm-pack build --release --target nodejs` in
`fancy-regex-wasm/`, then restore the checked-in `pkg/.gitignore` and
`pkg/package.json`.

## Local emulator

`src/emulator/` contains a small HTTP server that reads a built `.amplify/`
directory, evaluates the manifest's routes in order, serves static assets, and
spawns the declared compute entrypoints as child processes. It is intended for
local verification of adapter output and for the adapters' end-to-end tests;
it is not a production server.

```bash
npm run build
node dist/cjs/emulator/hosting-emulator.js --output-dir path/to/.amplify --port 8085
```

- `--output-dir` defaults to `./.amplify`.
- `--port` defaults to `8085`.
- Image optimization routes are not implemented and fall through to the next
  matching route.

## Development

```bash
npm run build   # emits dist/esm, dist/cjs, and the regex WASM in dist/fancy-regex-wasm
npm test        # unit and property tests
```

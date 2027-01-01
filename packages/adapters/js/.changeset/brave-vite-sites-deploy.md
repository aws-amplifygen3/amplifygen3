---
"@aws-amplifygen3/adapter-vite": major
---

Initial release of the Vite plugin: with `amplify()` in the `plugins` of a Vite 6, 7 or 8 config, `vite build` packages the app for AWS Amplify Gen 3 in `.amplify/` as a static site, a static site with an API server declared in `amplify.jsonc`, or native Vite SSR (`amplify({ ssr: true })`, or a server declared with `routes: ["/"]`). `vite dev` and `vite preview` run the server locally behind the same routes as the deployment, and `amplify({ headers })` sets response headers by path and overrides the cache policy of matching static files.

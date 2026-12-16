---
"@aws-amplifygen3/adapter-sveltekit": patch
---

Send requests under the app directory (`_app/` by default) that are not static files to the SvelteKit server. Before this fix, `/_app/env.js` and remote function calls under `/_app/remote/` returned 404. In an app whose client code reads dynamic public environment variables, every prerendered page imports `/_app/env.js` before hydrating, so none of those pages hydrated, and remote functions failed everywhere. Only `/_app/immutable/` is now cached as immutable. `/_app/version.json` and prerendered remote function results are no longer cached for a year.

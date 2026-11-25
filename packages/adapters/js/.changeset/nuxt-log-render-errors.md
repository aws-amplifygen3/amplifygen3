---
"@aws-amplifygen3/adapter-nuxt": patch
---

Log server-side render failures. A page that throws during server rendering answered 500 while the runtime log showed nothing, because Nitro only logs errors it considers unhandled or fatal. The preset now registers a Nitro plugin that logs every other 5xx from the `error` hook with the request method, path and status, without duplicating the lines Nitro already writes.

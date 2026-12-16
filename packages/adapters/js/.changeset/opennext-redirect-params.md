---
"@aws-amplifygen3/adapter-nextjs": patch
---

Fill in path params in `redirects()` destinations on Next.js 15. A redirect such as `/old/:slug` to `/new/:slug` sent `Location: /new/:slug`, and with i18n every locale-prefixed redirect sent `/:nextInternalLocale/...`; params in the path, query, hash and host now become capture references the router substitutes. A redirect the router cannot reproduce exactly, because its destination uses a value from `has` or a param the request left out, is applied by the server instead, as `next start` would.

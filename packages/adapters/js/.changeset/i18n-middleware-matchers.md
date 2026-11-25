---
"@aws-amplifygen3/adapter-nextjs": patch
---

Run middleware for default locale paths without a locale prefix on apps with i18n, and pass i18n and basePath to the middleware request so `nextUrl.pathname`, `nextUrl.locale` and `nextUrl.basePath` match Next.js. `locale: false` matchers are localized too. A matcher that cannot be localized exactly prints a build warning.

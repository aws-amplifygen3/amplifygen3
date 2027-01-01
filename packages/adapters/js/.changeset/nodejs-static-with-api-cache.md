---
"@aws-amplifygen3/adapter-nodejs": patch
---

A static directory served beside an API server (`static_directory` or `--static-dir`) is now deployed with `cacheControl: "public, max-age=0, s-maxage=3600"`, so the CDN caches its files for an hour while browsers revalidate on every request. Before, the hosting platform served them with `no-cache`.

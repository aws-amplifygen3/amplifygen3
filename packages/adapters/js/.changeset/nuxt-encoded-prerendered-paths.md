---
"@aws-amplifygen3/adapter-nuxt": patch
---

Serve encoded spellings of prerendered URLs from their emitted static files while preserving the matching route rule's headers and cache policy.

Preserve configured routes containing malformed percent escapes instead of failing the build while decoding them.

Resolve encoded alias destinations from the actual public output directory so both legacy and base-prefixed layouts serve their emitted files.

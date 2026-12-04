---
"@aws-amplifygen3/nodejs-server-runtime": patch
"@aws-amplifygen3/adapter-nextjs": patch
"@aws-amplifygen3/adapter-astro": patch
"@aws-amplifygen3/adapter-sveltekit": patch
"@aws-amplifygen3/adapter-nodejs": patch
---

Enforce the total server readiness deadline, cancel probes on failure and pending retry timers, and reject responses arriving after the startup timeout. Let successful probe responses drain without aborting their bodies. Rebuild adapters that vendor the shared runtime to ship the fix.

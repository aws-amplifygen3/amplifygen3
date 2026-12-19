---
"@aws-amplifygen3/adapter-astro": patch
---

Deliver `Astro.locals` to the render in `middlewareMode: "edge"`. The locals were forwarded in an `x-amplify-` request header, which the platform router refuses to set and strips before compute, so `Astro.locals` was always empty in edge mode. They now travel as `amplify-astro-locals`, still signed with the per-build key.

Edge middleware now always overwrites that header, so a value sent by a client never reaches the render on a path middleware covers. The render ignores a value that does not verify instead of answering 403, because requests that skew protection or a phased rollout send to another deployment carry locals signed with a different build's key.

After a deploy, requests still pinned to the previous deployment, and canary requests during a phased rollout, render without forwarded locals. A page that redirects when `Astro.locals.user` is missing sends those users to sign in again.

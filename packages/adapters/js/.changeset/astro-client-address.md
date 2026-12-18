---
"@aws-amplifygen3/adapter-astro": patch
---

Provide clientAddress to SSR pages, endpoints and edge middleware, preserving transport metadata when requests are cloned. Use the managed CloudFront viewer address on Amplify and the socket peer locally rather than trusting arbitrary forwarding headers.

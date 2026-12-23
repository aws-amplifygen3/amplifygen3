---
"@aws-amplifygen3/adapter-nextjs": patch
---

Fix deployments failing with "Routing rules contain N rule(s) the edge would not serve" for sites with about 10 or more prerendered pages, a regression in 1.1.1.

1.1.1 sends a prerendered page's generated file names (such as `/about.html`) to the server through rules that list every file. Those rules are too large for the hosting platform's routing rule limit, so it rejects the deployment. One short rule placed just before the static catch-all now sends those file names to the server, so the routes no longer grow with the number of pages. Page URLs are still served from static assets.

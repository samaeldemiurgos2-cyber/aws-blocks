---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Redirects answered at the front door keep the query string of the request when they stay within the app, on every front door: `/old?code=1` now goes to `/new?code=1`, and a trailing-slash redirect of `/auth/callback?code=abc` goes to `/auth/callback/?code=abc`. Before, the query was lost. When the destination has a query of its own the two are merged, and for a key in both the request's value wins, as in Nitro (both stay when the query is too long to compare; see the README). Redirects to another site (any absolute URL, also one on your own domain) still drop the query, because it can hold a sign-in code; in a custom manifest, `dropQuery: false` sends it. Redirects from the `redirects` table of `astro.config` still drop the query, as Astro does. Behind an ALB, a repeated query key keeps only its last value; an ALB and a REST API send `?flag` as `?flag=`.

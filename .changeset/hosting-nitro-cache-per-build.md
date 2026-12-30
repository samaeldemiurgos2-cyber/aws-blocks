---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

After a deploy, a Nuxt (Nitro) page with an `swr` or `cache` route rule no longer serves the HTML an earlier build cached, whose script files the new build doesn't have, so the page did not become interactive. The server's S3 cache now keeps each build's entries apart, under the build id that names the deployed assets. The cost: every deploy starts with a cold cache, so the first request for each entry renders or computes it again. That includes `defineCachedFunction`, `defineCachedEventHandler` and anything the app writes to `useStorage('cache')`. Entries of earlier builds are deleted after 7 days, as before. `useStorage('cache').clear()` now empties the current build's cache instead of failing with a `TypeError`.

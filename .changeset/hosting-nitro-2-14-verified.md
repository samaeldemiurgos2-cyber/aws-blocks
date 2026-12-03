---
"@aws-cdk-blocks/hosting": patch
"aws-cdk-blocks": patch
---

The Nitro adapter (Nuxt) accepts `nitropack` 2.14 without the out-of-range warning. Nuxt 4.7 requires `nitropack` 2.14, so every app on it was told at each build that its `nitropack` was "outside the version range this adapter was verified against". The adapter's changes to Nitro's `aws-lambda` handler apply to 2.14 as they do to 2.13: the app receives the path, the method and the binary request body of REST API, Application Load Balancer and payload 2.0 events.

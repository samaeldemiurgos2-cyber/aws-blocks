---
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/hosting": patch
"aws-cdk-blocks": patch
---

`Hosting` behind the CloudFront door no longer waits for a CloudFront invalidation when it uploads the runtime `config.json`, and it switches to a new build only after CloudFront may read the assets bucket and call the app's Web Function, image function and extra compute. If your `customAdapter` returns the same `buildId` on every deploy, an edge can serve the previous `config.json` for up to 60 seconds after a deploy.

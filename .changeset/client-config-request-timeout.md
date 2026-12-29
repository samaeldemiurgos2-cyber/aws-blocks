---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

One request for `/.blocks-sandbox/config.json` that never answered no longer blocks every later API call of the page until it is reloaded. The browser client now asks a second time after 5 seconds, next to the first request, and uses the answer that comes first. When nothing answers for 65 seconds, the waiting calls reject with `AWS CDK Blocks API URL not loaded` instead of waiting forever, and the next call asks again. A page whose config answers within 5 seconds sends one request, as before.

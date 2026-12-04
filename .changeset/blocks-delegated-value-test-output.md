---
"aws-cdk-blocks": patch
"@aws-cdk-blocks/bb-async-job": patch
"@aws-cdk-blocks/bb-cron-job": patch
"@aws-cdk-blocks/hosting": patch
---

Preserve unit-test reports by letting AsyncJob and CronJob tests exit naturally and capturing secret and config CLI messages in tests. Runtime behavior is unchanged.

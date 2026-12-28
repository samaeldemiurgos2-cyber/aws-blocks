---
'@aws-cdk-blocks/bb-cron-job': patch
'aws-cdk-blocks': patch
---

The local `CronJob` mock no longer runs a cron schedule twice for the same slot when its timer fires slightly early.

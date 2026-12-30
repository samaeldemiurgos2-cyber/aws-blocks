---
"@aws-cdk-blocks/bb-cron-job": patch
"aws-cdk-blocks": patch
---

Prevent the local CronJob mock from firing past cron slots when the host's clocks go back, even when the schedule uses UTC.

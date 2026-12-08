---
'@aws-cdk-blocks/bb-cron-job': patch
---
Fix the local CronJob mock running a cron schedule twice when clocks go back and the scheduled local time repeats. The mock now runs the handler once, at the second occurrence, as EventBridge Scheduler does. Deployed behavior is unchanged.

---
"aws-cdk-blocks": patch
"@aws-cdk-blocks/auth-common": patch
"@aws-cdk-blocks/bb-agent": patch
"@aws-cdk-blocks/bb-app-setting": patch
"@aws-cdk-blocks/bb-async-job": patch
"@aws-cdk-blocks/bb-auth": patch
"@aws-cdk-blocks/bb-compute": patch
"@aws-cdk-blocks/bb-cron-job": patch
"@aws-cdk-blocks/bb-dashboard": patch
"@aws-cdk-blocks/bb-database": patch
"@aws-cdk-blocks/bb-email-client": patch
"@aws-cdk-blocks/bb-file-bucket": patch
"@aws-cdk-blocks/bb-knowledge-base": patch
"@aws-cdk-blocks/bb-kv-store": patch
"@aws-cdk-blocks/bb-logger": patch
"@aws-cdk-blocks/bb-metrics": patch
"@aws-cdk-blocks/bb-realtime": patch
"@aws-cdk-blocks/bb-secret": patch
"@aws-cdk-blocks/bb-tracer": patch
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/hosting": patch
"@aws-cdk-blocks/pipeline": patch
"@aws-cdk-blocks/create-block": patch
---

The Building Block catalog in the `aws-cdk-blocks` README has a new AWS services column. It shows the services each block uses, and says so when a block provisions nothing itself or when its services depend on the configuration.

Each block README now carries a single `**AWS services:**` line, which the catalog reads. `npm run sync-docs:check` fails when a block has none, and `@aws-cdk-blocks/create-block` scaffolds the line.

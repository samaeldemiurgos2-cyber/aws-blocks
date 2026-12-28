---
"@aws-cdk-blocks/bb-app-setting": patch
"@aws-cdk-blocks/bb-auth": patch
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/bb-database": patch
"@aws-cdk-blocks/bb-kv-store": patch
"@aws-cdk-blocks/hosting": patch
"aws-cdk-blocks": patch
---

The logs of the Lambdas that run custom resources during a deploy now expire. These Lambdas are the provider framework functions for `AppSetting` secrets, `Database` migrations and `KVStore` indexes, plus Hosting's ISR tag-table seed and route-store writer. They used to log to `/aws/lambda/<function>`, which Lambda creates with no retention, so those logs were kept forever. Each one now logs to a log group the stack creates and deletes.

- `AppSetting`, `Database` and `KVStore`: the retention is `defaults.logRetention`.
- Hosting's ISR tag-table seed: the retention is `compute.logRetention`, or two weeks by default, the same as the revalidation worker. Its handler moves to the same log group.
- Hosting's route-store writer: the retention is one month. Its handler moves to the same log group.

The roles of these Lambdas, and of the handlers they call, now deny `logs:CreateLogGroup`, as `Auth`'s deploy-time Lambdas already did. A log line flushed after the stack has deleted a group can no longer recreate that group, with no retention, outside the stack.

Upgrading doesn't adopt or delete the `/aws/lambda/<function>` log groups that these Lambdas already created on a deployed stack. Those groups still keep their logs forever and stay behind when the stack is deleted. After upgrading, set a retention on them or delete them. Their names are `/aws/lambda/` followed by the function name, which CloudFormation usually starts with the stack name.

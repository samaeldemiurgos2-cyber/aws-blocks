---
'@aws-cdk-blocks/hosting': patch
---

The hosting README now says that the CloudFront door's alarms notify no one until `monitoring.subscriptions` is set, and that each alarm topic's customer-managed KMS key costs about $1 a month, rising to about $3 after two yearly rotations (a second key outside `us-east-1`), which `monitoring: { enabled: false }` removes. No behavior changes.

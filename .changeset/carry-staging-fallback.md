---
"@aws-cdk-blocks/core": patch
"aws-cdk-blocks": patch
---

Carry legacy local data over even when `.cdk-blocks/local/` is not writable, by staging copies beside the data instead of failing.

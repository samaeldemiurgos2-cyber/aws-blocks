---
'@aws-cdk-blocks/bb-kv-store': patch
'aws-cdk-blocks': patch
---

In local development, a failed `KVStore.put()` no longer leaves the rejected value in memory where a later write could save it to disk.

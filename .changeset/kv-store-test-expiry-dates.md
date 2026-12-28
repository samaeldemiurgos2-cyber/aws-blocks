---
'@aws-cdk-blocks/bb-kv-store': patch
'aws-cdk-blocks': patch
---

The `KVStore` tests no longer depend on an expiry date in January 2027. Behavior is unchanged.

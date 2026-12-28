---
'@aws-cdk-blocks/bb-kv-store': patch
'aws-cdk-blocks': patch
---

On AWS, `KVStore` `getBatch`, `putBatch` and `deleteBatch` now send up to 16 DynamoDB requests at a time instead of one after another, share that limit between parallel batch calls on one store, and slow down while DynamoDB throttles, so a large batch finishes much sooner, and when a request fails the entries already written are no longer always the first ones of the batch.

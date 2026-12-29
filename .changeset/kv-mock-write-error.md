---
'@aws-cdk-blocks/bb-kv-store': patch
'@aws-cdk-blocks/bb-knowledge-base': patch
'aws-cdk-blocks': patch
---

In local development, when `KVStore` can't save its data file and can't remove its temporary file either, the error you see is now the one from the save. The `KnowledgeBase` design notes say which throttling failure rates come from a model of Bedrock.

---
'@aws-cdk-blocks/bb-kv-store': patch
'aws-cdk-blocks': patch
---

In local development, a dev server killed while `KVStore` writes its data file no longer leaves the file cut short, which made the store empty at the next start. The store now writes a temporary file and renames it over `store.json`. Deployed apps are not affected.

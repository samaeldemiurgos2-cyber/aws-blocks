---
"@aws-cdk-blocks/bb-kv-store": patch
"aws-cdk-blocks": patch
---

Type the list that KVStore `appendToList()` returns as the stored list, using the input type of the schema, so a schema that transforms or brands its values no longer gives a type the value does not have. A schema that only brands its list items now returns the unbranded item type.

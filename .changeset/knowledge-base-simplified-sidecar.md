---
"@aws-cdk-blocks/bb-knowledge-base": patch
"aws-cdk-blocks": patch
---

In local development, `KnowledgeBase` now reads string attributes from a `.metadata.json` file in Bedrock's simplified format (`"category": "deployment"`). Before, the mock dropped them without a message, so a `filter` on such a key returned no results locally. Number, boolean, and list attributes are still left out locally. Editing a `.metadata.json` file now also rebuilds the local cache; before, the old metadata stayed until a document changed.

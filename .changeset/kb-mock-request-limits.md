---
'@aws-cdk-blocks/bb-knowledge-base': patch
---

`KnowledgeBase` now applies Bedrock's request limits in local development, so code that passes user input to `retrieve()` fails the same way locally as on AWS: a query longer than 20,000 characters, or a `filter` key longer than 100 characters, throws `KnowledgeBaseErrors.ValidationError` on both runtimes before any search runs (on AWS, before the request reaches Bedrock). On AWS, an over-long filter key now always fails with `ValidationError`; before, depending on the wording of Bedrock's error, it could surface as `InvalidFilter`.

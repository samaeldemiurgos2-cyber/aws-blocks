---
'@aws-cdk-blocks/bb-auth': patch
---
Reuse parsed TypeScript declarations when testing the Auth README, migration, and multi-block snippets. Each snippet still resolves its own dependencies and runs a full type check against the current files.

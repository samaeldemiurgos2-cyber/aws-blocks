---
"@aws-cdk-blocks/core": patch
---

An RPC method that calls `context.response.send(null)` now answers `null` instead of its return value.

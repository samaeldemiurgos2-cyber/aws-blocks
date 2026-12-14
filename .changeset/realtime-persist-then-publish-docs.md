---
"@aws-cdk-blocks/bb-realtime": patch
"@aws-cdk-blocks/create-blocks-app": patch
---

Documents that Realtime delivery is best-effort and how to build on it: save first, publish as a hint with an id and version, re-sync in `onReconnect`, and publish from an `AsyncJob` when a failed publish must be retried.

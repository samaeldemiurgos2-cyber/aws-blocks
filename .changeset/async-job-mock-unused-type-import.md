---
"@aws-cdk-blocks/bb-async-job": patch
"aws-cdk-blocks": patch
---

Remove an unused `AsyncJobState` type import from the `AsyncJob` mock entry source (`src/index.mock.ts`). The compiled output and the exported types are unchanged; `AsyncJobState` is still re-exported.

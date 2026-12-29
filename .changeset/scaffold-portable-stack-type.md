---
"@aws-cdk-blocks/create-blocks-app": patch
---

Fix `TS2742` when pnpm-installed apps emit declarations by using public types for the generated `blocksStack` export, the Amplify backend factory, and the demo API's FileBucket handles.

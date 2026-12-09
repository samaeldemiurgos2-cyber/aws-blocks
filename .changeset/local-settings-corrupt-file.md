---
'@aws-cdk-blocks/core': minor
'@aws-cdk-blocks/bb-app-setting': patch
'@aws-cdk-blocks/bb-secret': patch
'@aws-cdk-blocks/admin-ui': patch
---

Locally, an `AppSetting` or `Secret` now throws a `MockDataFileError` naming `.cdk-blocks/local/data/settings.json` or `secret-versions.json` when that file is not a valid JSON object, and a dashboard settings edit is refused, leaving the file unchanged where it used to be read as empty and rewritten with only the key being written, and `@aws-cdk-blocks/core/bb-utils` exports the shared `readMockJsonObject()` and `writeMockFileAtomic()` helpers.

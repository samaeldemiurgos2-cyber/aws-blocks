---
"@aws-cdk-blocks/core": patch
"aws-cdk-blocks": patch
---

Telemetry no longer removes `stackId` from `.cdk-blocks/config.json`, or from the same file in a folder that still has its old name. When that file was not valid JSON, for example because of a trailing comma, a merge conflict or a byte order mark, the first command that sent a usage event replaced it with a file that held only a telemetry project ID. Commands that started at the same time could also lose `stackId` from a valid file. A file that is not valid JSON now stays unchanged, and a valid one is replaced in one step.

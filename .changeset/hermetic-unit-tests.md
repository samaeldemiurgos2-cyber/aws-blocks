---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

No change in behaviour: tests only. Tests that start a child process with a hand-built environment now turn CLI telemetry off in it, so a first run on a machine that has never run the CLI no longer fails on the first-run notice.

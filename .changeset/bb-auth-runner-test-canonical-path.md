---
"@aws-cdk-blocks/bb-auth": patch
---

Fix a unit test runner assertion that failed when the OS temporary directory is reached through a symlink, as on macOS.

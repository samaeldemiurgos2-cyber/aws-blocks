---
'@aws-cdk-blocks/hosting': patch
---

The test that checks a missing package lookup stays quiet now watches everything written to stderr, so a stack trace printed in any way fails it. Behaviour is unchanged.

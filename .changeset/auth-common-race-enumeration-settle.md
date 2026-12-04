---
'@aws-cdk-blocks/auth-common': patch
---
Wait for pending promise continuations to drain before declaring an auth store race scenario settled. The race model still explores every enabled event and checks the store after each one. The auth store itself is unchanged.

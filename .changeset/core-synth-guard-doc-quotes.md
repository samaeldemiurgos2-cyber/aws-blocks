---
"@aws-cdk-blocks/core": patch
---

A test now checks that the docs quoting the synth-time error (the `aws-cdk-blocks` README, the scaffolded `AGENTS.md` and the API design guide) quote it as `synthGuard()` throws it, so rewording the message can't leave the docs quoting an error that no longer exists.

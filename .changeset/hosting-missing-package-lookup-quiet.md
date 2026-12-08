---
'@aws-cdk-blocks/hosting': patch
---

The Next.js adapter no longer prints an `ENOTDIR` stack trace when it looks for the optional `@opennextjs/aws` package and the app has not installed it. The build already continued with the bundled OpenNext version after the expected warning, so only the noisy trace is gone.

---
"@aws-cdk-blocks/bb-file-bucket": patch
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

Removed code nothing uses: a compiled file in `@aws-cdk-blocks/bb-file-bucket` that its exports never pointed to, and a development-only dependency of `@aws-cdk-blocks/bb-agent`. Imports, including `@aws-cdk-blocks/bb-file-bucket/mock-middleware`, work as before.

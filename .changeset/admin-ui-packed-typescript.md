---
'@aws-cdk-blocks/admin-ui': patch
---

The dashboard works when installed from npm. Every `/api/v1/*` request answered 500 with `Cannot find module 'typescript-<hash>'`, because the published build loaded `typescript` through a symlink that exists only in the CDK Blocks repository. The build now requires `typescript` by its own name, from the app's `node_modules`.

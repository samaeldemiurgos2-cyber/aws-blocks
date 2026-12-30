---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

When `npm run deploy` or `npm run sandbox` fails because AWS denied a request, the command now says so, whether an AWS Organizations policy explicitly denied it, and what to check. It reads the CDK output that it keeps at the `normal` and `quiet` log levels, so there is no such guidance with `--verbose` or `--debug`, or for a deploy that the sandbox starts after a file change.

After a failed deploy, `npm run sandbox` no longer suggests `npm run sandbox:destroy` for a sandbox that existed before that deploy, or that it could not check: it warns that a destroy deletes the sandbox's data.

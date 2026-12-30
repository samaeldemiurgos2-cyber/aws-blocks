---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

`Hosting`: the first deploy of an app with compute behind CloudFront is less likely to fail with `not authorized to perform: cloudfront:CreateInvalidation`. The IAM policy for the deploy-time invalidation was created only at the end of the deploy, seconds before it was needed. It is now created early, while the rest of the stack deploys. Existing stacks need no change.

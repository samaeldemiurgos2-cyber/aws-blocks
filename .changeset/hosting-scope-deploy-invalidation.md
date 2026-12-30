---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

`Hosting`: the deploy-time CloudFront invalidation now has `cloudfront:CreateInvalidation` only on the distribution the deploy creates, instead of on `*`. That permission is on the role shared by the stack's AWS SDK custom resources, so before this change any of them could invalidate any distribution in the account. Existing stacks need no change. The next deploy updates the policy.

---
'@aws-cdk-blocks/hosting': patch
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

Removed internal hosting code that never ran or that nothing read, and corrected comments and docs that did not match the code: `quotas.headerPolicies` has no effect. Behaviour, the public API and the synthesized CloudFormation templates are unchanged.

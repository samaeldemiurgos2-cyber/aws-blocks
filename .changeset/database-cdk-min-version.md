---
'@aws-cdk-blocks/bb-database': patch
'aws-cdk-blocks': patch
---

An app with a `Database` now synthesizes on `aws-cdk-lib` 2.257.0 to 2.261.x, which the package's peer range allows. Before, synthesis failed there with `cfn.addResourceDependency is not a function`, because that method exists only from 2.262.0.

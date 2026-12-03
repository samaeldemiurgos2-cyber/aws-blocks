---
'@aws-cdk-blocks/core': patch
---

After the first `npm run deploy` of an app fails and rolls back, the deploy now names the resources that stop the next deploy. With production defaults, CloudFormation does not delete a resource whose removal policy is `RETAIN` when it rolls a create back. Each such resource whose name the app fixes (the Aurora cluster of a `Database`, a DynamoDB table, a `FileBucket` bucket) then made every later deploy fail with `Resource of type '…' with identifier '…' already exists`, and nothing said where the resource came from. The deploy lists the resources that the rollback did not delete, and the resources whose name was already taken, each with an AWS CLI command that shows it. It prints no command that deletes a resource and deletes nothing itself: a resource whose name is taken can hold the data of a destroyed production stack.

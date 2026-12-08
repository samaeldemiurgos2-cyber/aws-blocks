---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/bb-lambda-compute': patch
'@aws-cdk-blocks/bb-container-compute': patch
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

The dev server now answers a JSON-RPC call with a 413 `PayloadTooLarge` when its request would exceed Lambda's 6 MB invoke payload limit on a serverless compute, the default (a container namespace keeps the 10 MiB limit), where it used to accept bodies up to 10 MiB that the deployed API Gateway never delivers to the function.

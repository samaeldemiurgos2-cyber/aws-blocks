---
'aws-cdk-blocks': patch
---
Avoid repeating identical CDK synths in the API front-door tests. The tests still synthesize a standalone stack and an embedded backend for both the CloudFront and API Gateway configurations.

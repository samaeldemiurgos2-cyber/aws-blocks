---
'@aws-cdk-blocks/bb-realtime': patch
'aws-cdk-blocks': patch
---

With `defaults.accessLogging` on, the Realtime WebSocket stage now also has execution logging at `INFO`, next to its JSON access logs. Data trace stays off, so message bodies are not logged. It uses the account-level API Gateway CloudWatch Logs role the access logs already need, so no second `AWS::ApiGateway::Account` is created. The execution log group (`/aws/apigateway/{apiId}/rt`) gets the stack's log retention and removal policy, instead of being left with no expiry outside the stack. A small custom-resource Lambda (CDK's `LogRetention`) applies them and reuses the group if it already exists, so turning `accessLogging` off and on again deploys cleanly. With `accessLogging` off (the default in both presets) nothing changes.

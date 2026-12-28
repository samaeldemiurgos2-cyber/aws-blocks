---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

The conversation history now keeps the token usage of an `Agent` turn that did not finish. The `assistant` row of a turn stopped by `maxLlmCalls` or `maxToolIterations`, or of a turn that failed, carries `metadata.usage` for the model calls that completed.

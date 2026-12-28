---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

Corrects the `ModelConfig.guardrail` docs: a Bedrock guardrail evaluates prompts and model responses, not tool results. To guard a tool that returns content you don't control, set `untrustedOutput: true` on it.

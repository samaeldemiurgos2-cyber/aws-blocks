---
"@aws-cdk-blocks/bb-agent": minor
"aws-cdk-blocks": patch
---

Bedrock prompt caching is now on by default: Strands adds cache points for the models it knows take them, including every `BedrockModels` preset. Set `cacheConfig: false` on the model to send no cache points. For an application inference profile backed by a cache-capable Anthropic model, set `cacheConfig: { strategy: 'anthropic' }` to skip model detection. Updates `@strands-agents/sdk` to 1.28.0.

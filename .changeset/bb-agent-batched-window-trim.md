---
"@aws-cdk-blocks/bb-agent": minor
"aws-cdk-blocks": patch
---

Long agent conversations now lose their oldest messages from the model's context, in batches. After a turn that leaves more than 1.5 times `conversation.windowSize` messages (60 with the default of 40), the agent keeps the last `windowSize` for later turns. A conversation that is already longer is sent in full once more and then trimmed.

The stored history does not change: `getConversation()` still returns every message. The exception is an `inferenceOnly` agent that reuses a `conversationId`: it has no message table, so its session is the only copy and trimmed messages are lost. Raise `windowSize` to keep more, or use `strategy: 'summarizing'`, which acts only when the model's context overflows.

Before, the result depended on the installed `@strands-agents/sdk`. Up to 1.28 the window had no effect and every turn sent the whole conversation. From 1.29 the history was trimmed on every turn, so Bedrock's prompt cache never matched the messages of a long conversation. Trimming in batches lets the turns in between reuse the cache. When the cache has expired between turns, or with `cacheConfig: false`, a long conversation costs more than with a trim on every turn; set a smaller `windowSize` to send less.

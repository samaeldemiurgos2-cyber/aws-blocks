---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

`Agent.getConversation()` now returns messages written in the same millisecond in the order they were written. Message ids come from a monotonic ULID generator, so a turn's tool call no longer comes back before the user message that caused it.

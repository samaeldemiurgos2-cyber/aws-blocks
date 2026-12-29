---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

A changed `systemPrompt` now reaches existing conversations. Restoring a conversation's session also restored the system prompt of its first turn, so after a deploy an open conversation kept running on the old prompt while its tools updated. The configured prompt now applies on every new turn. A turn paused on an approval finishes on the prompt it started with, and the next turn gets the new one. On the turn a conversation's prompt changes, reasoning blocks from earlier turns are left out of the request, because models that keep earlier thinking can reject reasoning produced under a different prompt.

Tools with `untrustedOutput` now use one nonce per conversation instead of one per turn. The system prompt and the delimiter around tool output always name the same nonce, and the prompt stays the same across turns, so the prompt cache keeps hitting. Agents without a session, such as `inferenceOnly` calls without a `conversationId`, still get a new nonce on every turn.

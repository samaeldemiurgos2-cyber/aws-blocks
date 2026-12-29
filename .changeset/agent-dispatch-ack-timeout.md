---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

On AWS, `agent.stream()` and `agent.resume()` now send a turn to the AgentCore Runtime again only when the request was throttled. Before, the AWS SDK also sent it again after a lost connection, a timeout or a 5xx answer, which could run the turn twice. They now throw `AgentErrors.StreamFailed` in those cases, and also when the runtime does not acknowledge the turn within 150 seconds, where they had no limit of their own. The error says that the outcome is unknown. The limit covers the wait for the runtime's answer to the request, not the time the AWS SDK needs to get credentials.

`RetryableConflictException`, which the SDK used to retry, now reaches the caller at once.

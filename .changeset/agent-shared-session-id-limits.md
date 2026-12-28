---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

An `inferenceOnly` agent with `sessionScope: 'shared'` uses the `conversationId` itself as the session id. `stream()` now throws `AgentErrors.InvalidUsage`, before dispatching the turn, when that id isn't 1 to 256 characters of lowercase letters, digits, `-` and `_`, the same way in local development and on AWS. Before, an id over 256 characters failed differently in each place: locally the turn ended with `StreamFailed: Internal error`, and on AWS `stream()` rejected with a raw AgentCore `ValidationException`. The deployed agent also hashes any session id over 256 characters, as it already did for ids under 33, so it never sends AgentCore an id outside the 33 to 256 characters it accepts.

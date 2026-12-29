---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

A Realtime stream cancelled before its subscription handle arrives now detaches that handle and rejects `established` with `AbortError` instead of reporting a successful attach. Repeated unsubscribe calls detach at most once. `createChat` does not submit a turn whose stream was abandoned while waiting for attachment.

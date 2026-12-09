---
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/create-blocks-app": patch
"aws-cdk-blocks": patch
---

Telemetry sends now wait up to 3 seconds for an answer from the telemetry endpoint, up from 500 ms, so fewer usage events are lost on a slow network. The wait covers the DNS lookup and the connection as well as the answer. The send still runs in a separate background process, so a CLI command never waits for it and its exit code does not change.

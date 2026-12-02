---
'@aws-cdk-blocks/bb-auth': patch
---

The synth test for a deployed stack without a stub identity provider now synthesizes without the sandbox context, so it covers the deployment its name describes. Behaviour is unchanged.

---
'@aws-cdk-blocks/bb-auth': patch
---
Reuse CDK synth results in Auth tests: check the guard error and unchanged baseline from the same rejected synth, and compare the same default-sender and SES-sender templates in the email configuration and upgrade tests. This removes duplicate synths without changing runtime behavior or synthesized infrastructure.

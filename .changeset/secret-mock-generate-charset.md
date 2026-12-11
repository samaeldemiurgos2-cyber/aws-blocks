---
"@aws-cdk-blocks/bb-secret": patch
"aws-cdk-blocks": patch
---

The local mock now seeds a `generate: true` secret the way Secrets Manager does: 32 characters from its default set of letters, digits and punctuation, with at least one of each. It used to seed a URL-safe base64 string, so code that put the value into a URL, header or connection string without encoding it worked locally and failed on AWS.

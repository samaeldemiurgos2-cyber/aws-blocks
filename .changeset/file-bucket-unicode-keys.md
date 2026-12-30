---
"@aws-cdk-blocks/bb-file-bucket": patch
"aws-cdk-blocks": patch
---

FileBucket now rejects object keys and scan prefixes containing unpaired surrogates with `ValidationFailed`. This prevents a local write from changing a different key before `onObjectCreated` fails to encode the filename.

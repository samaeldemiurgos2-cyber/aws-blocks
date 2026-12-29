---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

Generating the OpenRPC spec of an app that uses the Auth Block is faster: the type extractor parses each source file once instead of twice. The generated spec does not change.

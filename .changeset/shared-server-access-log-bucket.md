---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/bb-file-bucket': patch
---

The S3 server access log bucket used by `FileBucket` and by the core config bucket is now defined in one shared helper, so the two cannot drift apart. The synthesized templates are unchanged.

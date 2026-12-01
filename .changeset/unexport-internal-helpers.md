---
'@aws-cdk-blocks/admin-ui': patch
'@aws-cdk-blocks/bb-agent': patch
'@aws-cdk-blocks/bb-auth': patch
'@aws-cdk-blocks/bb-database': patch
'@aws-cdk-blocks/bb-file-bucket': patch
'@aws-cdk-blocks/bb-kv-store': patch
'@aws-cdk-blocks/bb-lambda-compute': patch
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Internal helpers that were only used inside their own file are no longer exported from that file. Nothing reachable through a package entry point changed.

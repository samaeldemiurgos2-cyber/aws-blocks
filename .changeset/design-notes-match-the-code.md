---
'@aws-cdk-blocks/admin-ui': patch
'@aws-cdk-blocks/auth-common': patch
'@aws-cdk-blocks/bb-agent': patch
'@aws-cdk-blocks/bb-app-setting': patch
'@aws-cdk-blocks/bb-auth': patch
'@aws-cdk-blocks/bb-compute': patch
'@aws-cdk-blocks/bb-cron-job': patch
'@aws-cdk-blocks/bb-dashboard': patch
'@aws-cdk-blocks/bb-database': patch
'@aws-cdk-blocks/bb-file-bucket': patch
'@aws-cdk-blocks/bb-lambda-compute': patch
'@aws-cdk-blocks/bb-logger': patch
'@aws-cdk-blocks/bb-realtime': patch
'@aws-cdk-blocks/bb-tracer': patch
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/create-block': patch
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

The design notes that ship with these packages (`DESIGN.md`, and `VPC-DESIGN.md` in `aws-cdk-blocks`) were corrected where they no longer matched the code. Four API doc comments that an earlier change had separated from their declarations are back: `mintChannelToken` and `LOCAL_TOKEN_SECRET` in `@aws-cdk-blocks/bb-realtime`, `assetProxyCoreJs` in `@aws-cdk-blocks/hosting`, and `setupBlocksInfra` in `@aws-cdk-blocks/core`. No behaviour changes.

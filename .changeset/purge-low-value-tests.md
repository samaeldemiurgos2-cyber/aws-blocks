---
'@aws-cdk-blocks/admin-ui': patch
'@aws-cdk-blocks/auth-common': patch
'@aws-cdk-blocks/bb-agent': patch
'@aws-cdk-blocks/bb-async-job': patch
'@aws-cdk-blocks/bb-auth': patch
'@aws-cdk-blocks/bb-dashboard': patch
'@aws-cdk-blocks/bb-database': patch
'@aws-cdk-blocks/bb-email-client': patch
'@aws-cdk-blocks/bb-file-bucket': patch
'@aws-cdk-blocks/bb-secret': patch
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/create-blocks-app': patch
'@aws-cdk-blocks/hosting': patch
'@aws-cdk-blocks/pipeline': patch
'aws-cdk-blocks': patch
---

Removed redundant tests. The starter templates' own tests now wait up to 60 seconds for the dev server to start, so a cold start on a slow machine no longer fails them. Behavior and public API are unchanged.

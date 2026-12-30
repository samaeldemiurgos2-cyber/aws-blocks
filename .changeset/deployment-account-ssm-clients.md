---
"@aws-cdk-blocks/core": minor
"@aws-cdk-blocks/bb-database": patch
---

`npm run db -- connect --stage` (and the other `db` commands with `--stage`), the `sandbox:destroy` cleanup of the database connection string, and the CloudFront check of `deploy --wait-live` now choose between environment access keys and `AWS_PROFILE` as CDK does. With both set, CDK uses the keys, but these used the profile. When the two named different accounts, `connect` stored the connection string in an account the app isn't deployed to, and `sandbox:destroy` left the password in SSM without a warning. If you ran `connect --stage` that way, run it again, and delete the parameter from the other account.

`db --stage` does not read `.env.production` or `.env.local`: export AWS settings that are only in those files before you run it.

`@aws-cdk-blocks/core/scripts` exports `deploymentClientCredentials()`, which returns the credentials configuration for an SDK client that must act as CDK does for a deployment target.

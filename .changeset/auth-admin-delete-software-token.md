---
'@aws-cdk-blocks/bb-auth': minor
'aws-cdk-blocks': patch
---

`auth.admin.deleteUserSoftwareToken(username)` removes a user's authenticator app (TOTP), as Cognito's `AdminDeleteSoftwareToken` does, so an administrator can help a user who lost the device that generates their codes. Their next sign-in no longer asks for a TOTP code, and they can enrol a new authenticator; with `mfa: { mode: 'required' }` and no other factor, that sign-in walks them through TOTP setup again. It is idempotent: a user with no authenticator app succeeds without a change. An unknown user fails with `UserNotFoundException`, and a username Cognito refuses with `InvalidParameterException`, locally and on AWS. Other MFA factors and the user's sessions are left as they are. The method is a `lifecycle` admin action, and that action's IAM grant now includes `cognito-idp:AdminDeleteSoftwareToken` on the user pool.

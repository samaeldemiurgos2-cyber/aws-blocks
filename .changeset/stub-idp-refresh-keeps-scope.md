---
"@aws-cdk-blocks/bb-auth": patch
"aws-cdk-blocks": patch
---

A refresh through the stub IdP now keeps the scope granted at sign-in. Before, every refresh answered `openid email profile`, even for a sign-in that asked for less. A refresh token the stub issued before this change still refreshes, to `openid email profile` as before. Rotation and revocation are still remembered per Lambda instance, so on a sandbox a spent or revoked refresh token can still refresh at another instance.

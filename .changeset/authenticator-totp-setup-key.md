---
"@aws-cdk-blocks/auth-common": patch
"@aws-cdk-blocks/bb-auth": patch
---

The `Authenticator` now shows the setup key when sign-in requires a user to set up an authenticator app (`mfa: { mode: 'required', types: ['TOTP'] }`). Before, it asked for a code without showing the key, so a user with no authenticator app enrolled could not finish signing in.

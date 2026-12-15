---
'@aws-cdk-blocks/bb-auth': minor
---

`auth.admin.createUser` takes a `messageAction` option, `'RESEND'` or `'SUPPRESS'`, as Cognito's `AdminCreateUser` does. `createUser(username, { messageAction: 'RESEND' })` sends the invitation again to a user who has not signed in yet with a new temporary password (the one you pass, else a generated one), so the old one stops working, without creating a user. A user that does not exist is refused with `UserNotFoundException`, and one that has already signed in with `UnsupportedUserStateException`. `suppressInvite: true` keeps working and means `messageAction: 'SUPPRESS'`, but it is deprecated, and `AdminCreateInit` now makes the two options exclusive. A pair that disagrees, passed from plain JavaScript, is refused with `InvalidParameterException`.

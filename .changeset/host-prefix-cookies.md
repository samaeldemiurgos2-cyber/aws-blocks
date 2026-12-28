---
"@aws-cdk-blocks/bb-auth": minor
"@aws-cdk-blocks/hosting": minor
---

`Auth` takes `session: { hostPrefix: true }`, which names its session, auto-sign-in and pending sign-in cookies with the `__Host-` prefix (`__Host-auth_<id>`, `__Host-autosignin_<id>`, `__Host-authpending_<id>`) and reads them only under those names. When apps are served at sibling addresses under one registrable domain, a page on one of them can no longer plant a cookie under these names for another. Turning it on signs everyone out once. The prefix needs `Secure`, so in local dev and behind a front door served over plain HTTP the cookies keep their plain names and the block logs a warning once.

Skew protection takes `hostPrefix: true` (`frontDoor.features.skewProtection`), which names the build-pin cookie `__Host-dpl`, sets it with `Secure`, and reads only that name, so a sibling subdomain can't pin a visitor to an older build. Turning it on drops existing pins once.

Both are off by default, and nothing changes without them.

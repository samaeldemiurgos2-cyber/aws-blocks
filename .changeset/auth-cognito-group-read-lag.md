---
"@aws-cdk-blocks/bb-auth": patch
---

The README's roles section and DESIGN.md now say that on AWS, `admin.addUserToGroup` and `admin.removeUserFromGroup` take effect once Cognito's group-membership read reflects them. Cognito doesn't document read-after-write consistency for that read, and a read sent a fraction of a second after a change has returned the old membership. Code that changes a group and immediately calls `requireRole`, `admin.getUser` or `admin.listGroupsForUser` should retry briefly. Behavior is unchanged.

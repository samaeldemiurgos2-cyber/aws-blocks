---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/bb-secret': patch
'@aws-cdk-blocks/admin-ui': patch
---
A local `Secret.put()` or dashboard settings save now writes only the edited entry of `settings.json`, so other entries such as `-0`, `1e400` or integers above 2^53 keep their text, using the new `setJsonObjectEntry` helper in `@aws-cdk-blocks/core/bb-utils`.

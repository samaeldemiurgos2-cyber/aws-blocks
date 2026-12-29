---
"@aws-cdk-blocks/bb-tracer": patch
"aws-cdk-blocks": patch
---

Stop inheriting expired local trace contexts in work that outlives a segment. Use the nearest open ancestor, or start a new trace if its root has already ended.

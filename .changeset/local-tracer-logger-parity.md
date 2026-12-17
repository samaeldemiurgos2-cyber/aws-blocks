---
'@aws-cdk-blocks/bb-tracer': patch
'@aws-cdk-blocks/bb-logger': patch
---

The local tracer and logger now behave like the deployed ones in three places. `addAnnotation` applies the X-Ray SDK's own check and warns about what it rejects: non-string keys, and values that are not a boolean, a string or a finite number (`NaN`, `Infinity` and plain objects, for example). `getTraceId()` returns an id in X-Ray's `1-<8 hex>-<24 hex>` format instead of a UUID. Log entries written during a local trace carry its `traceId`, so correlation code can be tested without a deploy.

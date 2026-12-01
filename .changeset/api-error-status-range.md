---
"@aws-cdk-blocks/core": patch
"aws-cdk-blocks": patch
---

`ApiError` now stores and sends a status that is neither an integer from 200 to 599 nor a reserved JSON-RPC code (such as `100`, `600` or `404.5`) as `500`, in local dev and on AWS, and a RawRoute answers a reserved code with HTTP `500`, so the client's `e.status` and a RawRoute's response status are always final HTTP status codes.

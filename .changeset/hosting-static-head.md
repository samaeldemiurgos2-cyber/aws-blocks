---
"@aws-cdk-blocks/hosting": patch
"aws-cdk-blocks": patch
---

Serve static HEAD requests on the API Gateway REST door from S3 metadata when the client does not accept gzip. The response keeps the stored Content-Length without fetching the asset or honoring Range. ALB, HTTP API, and HEAD requests that accept gzip retain their existing behavior.

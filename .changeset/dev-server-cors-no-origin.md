---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

The local dev server no longer sends `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials` or the other `Access-Control-Allow-*` headers on a request without an `Origin` header, such as `curl`, a same-origin `GET` or a server-side call. That request gets `Vary: Origin` only, as from the deployed API. A preflight (`OPTIONS`) still lists the allowed methods and headers with or without an `Origin`, and a request with an `Origin` gets the same headers as before.

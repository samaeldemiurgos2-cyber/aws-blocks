---
"@aws-cdk-blocks/core": minor
---

Add `binary: true` to `RawRoute`, for routes that receive or send bytes that aren't UTF-8 text (uploads, images, protobuf). In such a route, `ctx.request.body` yields the exact bytes the client sent, on Lambda too, and `ctx.response.send()` with a `Buffer`, `Uint8Array` or `ArrayBuffer` sends the raw bytes instead of their JSON serialization, as `application/octet-stream` unless the handler sets a `Content-Type`. Routes without the option, and apps with no binary route, are unchanged.

The first binary route in a backend sets `binaryMediaTypes: ['*/*']` on its REST API, which applies to the whole API:

- Every request body, JSON-RPC included, reaches the Lambda base64-encoded, which adds a third to its size against Lambda's 6 MB invocation limit: the largest request body drops from about 6 MB to about 4.5 MB. The dev server answers a larger JSON-RPC call to a serverless compute with a 413 `PayloadTooLarge`, as it already does at 6 MB; a container namespace keeps its 10 MiB limit. Move large files with `FileBucket`'s presigned URLs.
- An integration you add to the stack's `gateway` yourself also receives binary bodies: a Lambda proxy integration gets them base64-encoded with `isBase64Encoded: true`, and a non-proxy integration whose mapping template expects text needs `contentHandling: ContentHandling.CONVERT_TO_TEXT`.

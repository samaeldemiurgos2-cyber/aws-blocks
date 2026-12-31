---
'@aws-cdk-blocks/bb-file-bucket': patch
---

In local development, presigned URLs now handle conditional and range requests like S3. A download sends an `ETag` and answers `If-Match`, `If-None-Match` and a single `Range`. An upload with `If-None-Match: *` returns 412 instead of overwriting an existing file. An upload with `If-Match` returns 412 when the file has another `ETag`, and 404 when there is no file.

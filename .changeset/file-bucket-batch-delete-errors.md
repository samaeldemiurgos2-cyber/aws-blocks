---
'@aws-cdk-blocks/bb-file-bucket': minor
---

Handle `FileBucketErrors.BatchIncomplete` when `FileBucket.deleteBatch()` receives individual deletion failures in an HTTP 200 response. The error reports the affected chunk's start index and size, failed count, and completed chunk count. Successful deletions remain applied and later chunks are left unattempted.

---
'@aws-cdk-blocks/bb-file-bucket': patch
---

The local FileBucket mock now keeps delete markers in a versioned key's history. After uploading, deleting, and re-uploading a key, permanently deleting the newest version makes the earlier delete marker current again, so `get()` returns `null`, `scan()` omits the key, and no data version is reported as current, matching S3.

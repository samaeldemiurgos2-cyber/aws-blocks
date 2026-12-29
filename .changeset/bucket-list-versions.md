---
'@aws-cdk-blocks/bb-file-bucket': patch
---

On AWS, `FileBucket.listVersions(path)` no longer reads the versions of every other key that starts with `path`, so listing `img1` in a bucket that also holds `img10`, `img11` and so on takes at most one more S3 request than `img1` alone needs.

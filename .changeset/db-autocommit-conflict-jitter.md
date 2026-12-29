---
'@aws-cdk-blocks/bb-database': patch
---

`Database`: when a few single `query()` or `execute()` statements conflict on the same row of a DSQL cluster at the same moment, more of them now succeed, and sooner. The block waited a fixed 50, 100 and 200 ms before its three retries, so statements that conflicted together ran again together and conflicted again. It now waits a random time up to those limits, as `transaction()` with `retryOnConflict` does. The number of retries and the longest total wait (350 ms) are the same.

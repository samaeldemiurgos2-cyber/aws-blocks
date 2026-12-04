---
'@aws-cdk-blocks/bb-async-job': patch
---
Make the local AsyncJob tests wait for completed or dead-lettered jobs rather than sleeping for a fixed duration. Delayed-delivery tests check the deadline with a scoped clock for both single and batch submissions. Runtime behavior is unchanged.

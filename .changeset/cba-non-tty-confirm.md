---
"@aws-cdk-blocks/create-blocks-app": patch
---

Adding AWS CDK Blocks to an existing project (or an Amplify Gen 2 project) without `--yes` now exits with status 1 and says to pass `--yes` when stdin ends before the `Proceed? (y/N)` question gets an answer. It used to print `Proceed? (y/N)`, read the end of input as "no", write nothing and exit 0, so a script or CI job carried on as if the backend had been added. Answering "no" still exits 0, and an answer piped on stdin (`echo y | …`) still works.

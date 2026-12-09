---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

When the first deploy of an app with `Hosting` fails after the build was uploaded and before its CloudFront distribution is ready, the hosting bucket no longer blocks the rollback. Before, such a stack ended in `ROLLBACK_FAILED`, and a later delete in `DELETE_FAILED`, with "The bucket you tried to delete is not empty. You must delete all versions in the bucket." on the hosting bucket. The resource that empties the bucket waited for the bucket policy, which names the distribution, so it did not exist yet and the rollback had nothing to empty the bucket with.

That resource now gets its permissions from a policy on the auto-delete function's role (`HostingBucketAutoDeleteAccess`: `s3:GetBucketTagging` and `s3:ListBucketVersions` on the bucket, `s3:DeleteObject` and `s3:DeleteObjectVersion` on its objects) and waits for that policy instead of the bucket policy. It needs only the bucket, and every upload waits for it. A deploy that fails while an upload is still running is not fully covered: that upload goes on writing. The CloudFront door gives it time to end, because CloudFormation deletes the upload function and its role (about 20 seconds) before it empties the bucket. An upload that runs much longer than that, or one on another door, can still leave objects behind, and that rollback ends in `ROLLBACK_FAILED` as before.

The next deploy of an existing stack adds the policy and replaces nothing: the resource that empties the bucket keeps its logical id. With `storage.retainOnDelete: true` nothing changes: the bucket is kept and nothing empties it. A stack already in `ROLLBACK_FAILED` for this reason can only be deleted: empty the bucket, all versions included, then delete the stack.

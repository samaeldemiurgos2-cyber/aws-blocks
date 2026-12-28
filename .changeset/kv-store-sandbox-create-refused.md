---
'@aws-cdk-blocks/bb-kv-store': patch
'aws-cdk-blocks': patch
---

In a sandbox, a KVStore index change that DynamoDB refuses no longer leaves the stack without its table. The index manager now checks index names before it deletes the table and, if DynamoDB refuses the new table or the wait for the delete fails, creates the table again with its previous indexes and settings and writes its items back before it fails. The next deploy with the cause fixed then works. Status checks after the delete are tried again on throttling and 5xx errors, the SDK retries `LimitExceededException` (too many table operations at once in the account), and a `CreateTable` answered with `ResourceInUseException` is checked before anything else is created or written, so a table created by a call whose response was lost gets its items back.

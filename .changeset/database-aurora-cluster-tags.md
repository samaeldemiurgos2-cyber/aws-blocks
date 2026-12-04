---
'@aws-cdk-blocks/bb-database': patch
'aws-cdk-blocks': patch
---

An `aurora` `DatabaseCluster` can now be created by a stack that has no stack tags, such as one created from the synthesized template with the CloudFormation console or CLI. Before, the cluster's create failed there with `(Service: Rds, Status Code: 500)`: the service does not create an express-configuration cluster whose only tags are CloudFormation's own.

The cluster now carries the tags applied with `Tags.of()` in the synthesized template, including `blocks:deployment-type` and the `app=<id>` tag that `defaults.appIdentity` stamps on every resource. It keeps its logical id and its other properties, so an existing cluster is updated in place, not replaced.

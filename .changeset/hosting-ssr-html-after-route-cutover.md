---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

On the CloudFront door, a deploy no longer serves the new build's server-rendered HTML while the router's route table still names the previous build. The server's code used to go live as soon as CloudFormation updated the Lambda function, a minute or more before the deploy wrote the route table, so the new HTML's hashed scripts returned 404 and the page never hydrated. The server origin's REST API now invokes a `live` alias that points at a published version of the function, and the alias moves to the new version right after the route table is written. CloudFront still takes up to about half a minute to copy the route table to every edge location, and an edge without it can still answer 404 for the new assets in that time. The first deploy after the upgrade adds the alias and still has the earlier ordering once. The Web Function compute and the other doors are unchanged; the README describes their ordering.

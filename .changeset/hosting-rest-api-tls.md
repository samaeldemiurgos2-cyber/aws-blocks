---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Every API Gateway REST API that Hosting creates now accepts only TLS 1.2 or later on its own `execute-api` endpoint: the server-origin and image-optimizer REST APIs behind the CloudFront door, and the REST API of the `apiGateway` door with `api: 'rest'`. Without a security policy a REST API gets API Gateway's `TLS_1_0` default, which also accepts TLS 1.0 and 1.1, and the `execute-api` hostname stays reachable next to CloudFront or a custom domain. These APIs now use `SecurityPolicy_TLS13_1_2_PQ_2025_09`, the policy the REST door's custom domain already uses (TLS 1.2 and 1.3 with the cipher suites of `TLS_1_2`, preferring hybrid post-quantum key exchange), with the `BASIC` endpoint access mode. On an existing stack each REST API is updated in place and keeps its URL, and its stage gets a new deployment; API Gateway takes about 15 minutes to apply the new policy and keeps serving requests while it does.

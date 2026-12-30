---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/bb-tracer': patch
'aws-cdk-blocks': patch
---

The shared API Gateway REST API now accepts only TLS 1.2 or later on its `execute-api` endpoint, and its stage is traced in X-Ray when the app contains a `Tracer`.

- **TLS.** Without a security policy, a REST API gets API Gateway's `TLS_1_0` default, which also accepts TLS 1.0 and 1.1. The gateway now sets an enhanced security policy for its endpoint type with the `BASIC` endpoint access mode: `SecurityPolicy_TLS12_2018_EDGE` on the default edge-optimized endpoint, and `SecurityPolicy_TLS13_1_2_PQ_2025_09` (TLS 1.2 and 1.3, preferring hybrid post-quantum key exchange) on the `REGIONAL` endpoint of the `cloudfront` API front door. Clients that only speak TLS 1.0 or 1.1 can no longer connect. On an existing stack the REST API is updated in place and keeps its URL; API Gateway takes about 15 minutes to apply the new policy and keeps serving requests while it does.
- **Tracing.** An enabled `Tracer` already turns on X-Ray Active tracing on every compute. It now also turns on X-Ray tracing on the gateway's stage, so a trace starts at API Gateway. Without a `Tracer` the stage is not traced, as before.

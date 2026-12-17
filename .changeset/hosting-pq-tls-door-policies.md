---
'@aws-cdk-blocks/hosting': patch
---

The `alb` front door and the `apiGateway` front door with `api: 'rest'` now negotiate hybrid post-quantum key exchange (ML-KEM) with the browsers and clients that offer it, at their custom domain. The ALB's HTTPS listener (also the router of the `stacked` door) moves from the `ELBSecurityPolicy-TLS13-1-2-2021-06` policy to `ELBSecurityPolicy-TLS13-1-2-PQ-2025-09`, and the REST API's custom domain moves from `TLS_1_2` to `SecurityPolicy_TLS13_1_2_PQ_2025_09` with endpoint access mode `BASIC`. Each new policy keeps the TLS versions (1.2 and 1.3) and cipher suites of the one it replaces, so clients that don't offer post-quantum key exchange connect as before. The next deployment updates the existing listener and domain name; neither is replaced. Changing an ALB listener's security policy can interrupt connections on a load balancer that is handling a high volume of traffic, so deploy this upgrade in a quiet period.

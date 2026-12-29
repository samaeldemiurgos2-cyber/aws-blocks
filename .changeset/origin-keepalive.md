---
'@aws-cdk-blocks/hosting': patch
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/bb-container-compute': patch
'aws-cdk-blocks': patch
---

CloudFront keeps an idle connection to a regional API Gateway API open for up to 60 seconds, and to an Application Load Balancer for up to 50 seconds, instead of 5. A request that arrives within that time can reuse the connection instead of waiting for a new one to the stack's Region. This covers server-rendered pages (Next.js, Nuxt, SvelteKit, Astro on `compute.type: 'lambda'`), Nuxt images, the API of a backend with `apiFrontDoor: 'cloudfront'`, and the stacked CloudFront and ALB front door. API calls of a backend on the default `apiFrontDoor`, and API calls through a custom front door (`frontDoor: { kind: 'custom' }`), are unchanged. If you lowered the idle timeout of a CDK Blocks load balancer that CloudFront reaches, keep it above 50 seconds. The next deploy updates the distribution in place.

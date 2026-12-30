---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A Nuxt / Nitro route rule `'/': { prerender: true }` now serves only the home page and the build's static files from S3. Behind CloudFront and the ALB it sent every path there, so server-rendered pages and API routes returned 404. HTML files at the top of `public/` (`google123.html`) are now served from S3 with or without that rule; behind CloudFront, a file there whose name a browser percent-encodes (`my page.html`) is served from S3 only with it.

With that rule, a file at the top of `public/` is now found only under the URL a browser sends for its name: link to `/Q&A.pdf`, not `/Q%26A.pdf`. A file with `+` in its name is no longer reachable behind CloudFront; rename it. Behind an ALB, a file there with `?` or `"` in its name now fails the deploy; rename it too.

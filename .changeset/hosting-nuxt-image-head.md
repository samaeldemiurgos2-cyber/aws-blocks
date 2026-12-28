---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

The Nuxt image function (`@nuxt/image` with IPX) downloads each original from S3 once instead of twice. It read the metadata with a `GetObject` whose body it never consumed, so each image also left an S3 connection open, and a function instance could stop answering after about 50 images. It now reads the metadata with `HeadObject`, which the function's existing permissions cover.

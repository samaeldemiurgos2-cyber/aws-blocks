---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Next.js image optimization now works behind the API Gateway front doors. The HTTP and REST doors route `/_next/image`, and the `/_next/image/` that apps with `trailingSlash: true` request, to the image function (under the `basePath`, when the app has one), and the REST door hands that function the event format it reads. Before, neither door had a route for it, so every `next/image` request got a 404.

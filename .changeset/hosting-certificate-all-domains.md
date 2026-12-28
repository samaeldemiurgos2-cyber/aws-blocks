---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

On the CloudFront door, a `domain` with several names in `domainName` (such as `example.com` and `www.example.com`) and a hosted zone now gets one certificate that covers every name. The certificate covered only the first name, so CloudFront rejected the others and the deploy failed. The certificate of an app with a single domain name doesn't change, nor does a `certificate` you pass yourself. An app that already deploys with several names because the first is a wildcard that covers the others (such as `*.example.com` with `app.example.com`) gets a new certificate on its next deploy. The new certificate is issued before the distribution switches to it, so that deploy can take several minutes longer.

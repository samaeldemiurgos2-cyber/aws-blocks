---
"@aws-cdk-blocks/create-blocks-app": patch
---

The `nextjs` template installs Next.js 16.4 (`~16.4.3`) instead of the latest 16.x. Next.js 16.5 fails the OpenNext build of a new app with `Could not resolve "@next/safe-image-optimization-wasm32"`. The fix ships in `@opennextjs/aws` 4.2.2 (opennextjs/opennextjs-aws#1384), and the template allows Next.js 16.5 again once it moves to that release.

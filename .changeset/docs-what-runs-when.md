---
"aws-cdk-blocks": patch
"@aws-cdk-blocks/create-blocks-app": patch
---

Document when the backend module runs. The README and the scaffolded `AGENTS.md` gain a "What runs when" section: `cdk-blocks/index.ts` is imported at CDK synth, on each Lambda cold start and by the local dev server, so its top-level statements run in all three. It shows a data call and a network call at module scope, which fail synth or run before any request, and the same work done inside an API method or lazily on first use.

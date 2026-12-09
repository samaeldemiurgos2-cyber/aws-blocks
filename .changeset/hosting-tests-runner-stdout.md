---
"@aws-cdk-blocks/hosting": patch
---

The Astro, Next.js, Nuxt and SvelteKit adapters now print their progress notes (`🔗 Detected …`, `🚀 Lifted …`, `ℹ️  Astro redirect(s) left …`) on stderr, like their other build messages, instead of stdout.

---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A server-rendered Astro 4, 6 or 7 app without an `adapter` can now build: `Hosting` installs an `@astrojs/node` release that fits the installed Astro, and warns when it is outdated or covered by a security advisory. Synth stops with an update command on Astro versions that only outdated or crashing `@astrojs/node` releases support.

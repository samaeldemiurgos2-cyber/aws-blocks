---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

`cdk synth` no longer fails with `Could not resolve "@modelcontextprotocol/client"` while esbuild bundles the backend of an app installed without automatic peer installation, such as pnpm with `autoInstallPeers: false` or npm with `legacy-peer-deps`. `@strands-agents/sdk` requires `@modelcontextprotocol/client` as a peer dependency and `@aws-cdk-blocks/bb-agent` did not declare it, so those installs left it out. The bundle failed in apps with no `Agent` too, because esbuild resolves the agent's Strands import in every backend that imports `aws-cdk-blocks`, and an `Agent` failed on its first turn in local dev. `@aws-cdk-blocks/bb-agent` now depends on `@modelcontextprotocol/client` `^2.3.1`.

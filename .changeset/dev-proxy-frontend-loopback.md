---
"@aws-cdk-blocks/core": patch
---

fix: the dev server reaches a custom frontend command that listens only on `::1`

The frontend commands that `cdk-blocks dev` detects bind `127.0.0.1`. A custom frontend command can instead listen
only on `::1`, as `vite --port 3100` does on some hosts. When `localhost` resolved to `127.0.0.1` in the dev server,
every page returned `502 Frontend server unavailable` although the dev server reported ready. The frontend proxy now
tries `127.0.0.1` and then `::1` on each new connection, for pages and for WebSocket upgrades.

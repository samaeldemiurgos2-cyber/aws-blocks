---
"@aws-cdk-blocks/core": patch
"aws-cdk-blocks": patch
---

On Windows, `npm run dev` now starts when the pidfile a hard-killed dev server left behind names a pid that Windows has since given to another process. A live pid counts as the recorded dev server only if its process started before the pidfile was written. When Windows can't say when the process started (for example `powershell.exe` can't run), the pid still counts as the dev server, so the start is refused as before.

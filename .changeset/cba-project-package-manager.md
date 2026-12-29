---
"@aws-cdk-blocks/create-blocks-app": patch
---

`create-blocks-app` now installs dependencies with the project's own package manager instead of always running `npm install`. It reads the `packageManager` field, then a lockfile or `pnpm-workspace.yaml` in the project or the workspace root that lists it, then the manager that launched the CLI (`pnpm dlx`, `yarn dlx`, `bunx`), and falls back to npm. The "Next steps" it prints use the same manager.

In a pnpm project it gives the backend a distinct workspace package name, adds `"cdk-blocks": "workspace:<backend-name>@*"` to the app's dependencies, and lists `cdk-blocks/` in the `pnpm-workspace.yaml` pnpm reads for the app, creating the file or its `packages` list when needed. When that file's `packages` entry is not a plain list, the CLI stops before writing anything and prints the entries to add. Yarn Berry's Plug'n'Play install is not supported yet.

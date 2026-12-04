# Running Auth unit tests

After building the repository, run `npm test -w packages/bb-auth` from the root. Node runs up to two files at a time. Each file gets a private working directory before its modules load, so clearing local mock data does not affect other files. Resolve read-only fixtures relative to the module; write mock project data relative to the working directory. The parent runner cleans up after the file processes exit, even on failure.

Runs that regenerate migration fixtures or specify CDK or native-spec output stay serial. Outside file isolation, the guard and BlocksStack synth helpers resolve a relative `CDK_OUTDIR` from `packages/bb-auth/dist/`, as before. An explicit working directory passed to the guard helper takes precedence.

The property snapshots share a CDK process, not a stack: each configuration gets its own app, stack and assembly. If the batch fails, its test reports the error and the comparisons synthesize on demand, just as they do for CLI-filtered runs. The snapshot probe inherits the caller's working directory and environment; unlike the two baseline helpers, it does not select `dist/` as its default.

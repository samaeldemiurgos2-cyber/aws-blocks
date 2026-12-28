---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

`npm run dev` no longer loads the TypeScript compiler on every backend save to look for `secret()` and `config()` calls when the source text shows there are none. An app with a file that contains a backslash, or that has the word `secret` or `config` and imports from a module that exports those functions (such as `aws-cdk-blocks`), is still parsed. The generated types are the same. When no file needs parsing, `npm run typegen`, with or without `--check`, also no longer fails if `typescript` is not installed.

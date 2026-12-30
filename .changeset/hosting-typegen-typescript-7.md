---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

`hosting-typegen` no longer crashes with `Cannot read properties of undefined (reading 'Latest')` when TypeScript 7 is installed. TypeScript 7 replaced the compiler API that typegen uses, so typegen now says so and gives the install command that adds the TypeScript 6 API beside TypeScript 7. When `typescript` is TypeScript 7 or is missing, `hosting-typegen` and `npm run typegen` write nothing and exit 0 instead of 1, so a `predev` hook no longer stops the dev server; with `--check` they still exit 1.

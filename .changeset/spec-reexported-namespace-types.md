---
"@aws-cdk-blocks/core": patch
"aws-cdk-blocks": patch
---

`npm run spec` (`cdk-blocks generate spec`) now describes the parameters and results of an API namespace that `cdk-blocks/index.ts` re-exports from another file (`export { orders } from './orders.js'`, `export * from './orders.js'`, or an import followed by `export { orders }`) or exports under another name (`export { orders as shop }`). Before, the OpenRPC spec, and the native clients generated from it, described every method of such a namespace as `unknown`. The same now holds for a namespace that exists only in some configurations (`export const socialApi = social?.createApi()`), and for a method written as a function-valued property (`ping: async (count: number) => …`) of a namespace constructed in the entry file. A method tagged `@blocksSkipCodegen` is now left out of the spec when its namespace is defined in another file, as it already was for one defined in the entry file. When the spec still has no TypeScript types for a method, `generate spec` now prints a warning that names it.

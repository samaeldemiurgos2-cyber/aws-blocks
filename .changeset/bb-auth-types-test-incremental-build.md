---
"@aws-cdk-blocks/bb-auth": patch
"aws-cdk-blocks": patch
---

The compile-time type test of `Auth` (`src/types-test.ts`) now gives the same result in an incremental build as in a full one. Three of its negative cases were reported on a different line when TypeScript checked the package's files in a different order, so `tsc --build` failed after an edit to an unrelated file and kept failing until a forced rebuild. Behaviour and the public types are unchanged.

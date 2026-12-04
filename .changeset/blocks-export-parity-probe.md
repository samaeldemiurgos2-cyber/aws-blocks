---
'aws-cdk-blocks': patch
---
Avoid loading the same package twice under the same condition in the export parity tests. The tests still check export names, browser error constants, and browser bundles separately.

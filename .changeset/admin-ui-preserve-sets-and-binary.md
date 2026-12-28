---
'@aws-cdk-blocks/admin-ui': patch
---

Editing a deployed record in the dashboard no longer destroys the DynamoDB sets and binary values it holds. JSON cannot represent those types, so saving any field of such a record replaced a string set with an empty map. The dashboard now marks the record as not editable, names the field and its type, and refuses the write on the server. Saving an edit to a deployed record now also needs the `dynamodb:GetItem` permission, because the server checks the stored record first.

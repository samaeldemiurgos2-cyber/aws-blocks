---
'@aws-cdk-blocks/bb-database': patch
---
Give each Kysely test its own migrated schema on one local PostgreSQL-compatible cluster. The tests still exercise real queries, transactions, savepoints, and error handling; the database block is unchanged.

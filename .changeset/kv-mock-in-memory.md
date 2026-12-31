---
'@aws-cdk-blocks/bb-kv-store': minor
---

The local mock of `KVStore` and `LegacyKVStore` reads the environment variable `BLOCKS_KV_MOCK_IN_MEMORY`. Set to `1` or `true`, the mock loads `store.json` and never writes it, for a test suite or a seed script that makes many writes: each write puts the whole store in the file, so 8,000 writes one after the other take about 32 s with the file and 0.1 s without it. The default is unchanged.

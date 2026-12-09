# AppSetting — Design

**Package:** `@aws-cdk-blocks/bb-app-setting`
**Type:** Primitive (new infrastructure)
**AWS Service:** SSM Parameter Store (String + SecureString)

## When a value is sensitive: `AppSetting(secret: true)` vs `Secret`

`AppSetting(secret: true)` stores an SSM Parameter Store **SecureString** — KMS-
encrypted at rest, free for standard parameters, but with no per-secret resource
policy, no cross-region replication, and no rotation. For a credential that
protects a production app, the **`Secret`** block (AWS Secrets Manager) is the
recommended choice, matching AWS's own guidance that credentials belong in
Secrets Manager
([*Where should I store my application data?*](https://docs.aws.amazon.com/systems-manager/latest/userguide/systems-manager-parameter-store.html)).
Treat `AppSetting(secret: true)` as a free, encrypted fallback for a low-value
secret only. See [`bb-secret/DESIGN.md`](../bb-secret/DESIGN.md#when-to-use-secret-vs-appsettingsecret-true)
for the full comparison. The user-facing docs phrase this in AWS CDK Blocks terms and
link to the AWS page rather than naming the services inline.

## Infrastructure (CDK)

### String Parameters (`secret` not set or `false`)

Creates one `aws-cdk-lib/aws-ssm.StringParameter` per AppSetting instance:

- **Parameter name:** Taken from `options.name`
- **Parameter type:** String (standard tier, 4 KB limit, free)
- **Initial value:** Serialized form of `options.value` (JSON string for objects, raw string for strings)
- **Permissions granted to the shared execution role (`this.executionRole`):**
  - `ssm:GetParameter` on the parameter ARN
  - `ssm:PutParameter` on the parameter ARN (not granted to a setting created with `AppSetting.fromExisting()`, which is read-only)
- **Config key:** The parameter name is also registered as `BLOCKS_SSM_PARAM_{ID}`, which is part of existing deployed config. The AppSetting runtime does not read it: it resolves the parameter as `options.name`, or `/{fullId}` when no name is given

### SecureString Parameters (`secret: true`)

CloudFormation cannot natively create SSM SecureString parameters. The CDK implementation uses a Custom Resource Lambda to create and manage the parameter:

- **Custom Resource Lambda:**
  - Uses `lambda.Code.fromInline()` with `@aws-sdk/client-ssm` and `crypto`
  - On `Create`: generates a **random** secret via `crypto.randomBytes(32).toString('base64url')` and calls `PutParameterCommand` with `Type: 'SecureString'`, `Overwrite: false` (no serialized initial value — secrets never come from source)
  - On `Delete`: calls `DeleteParameterCommand` to clean up the parameter
  - On `Update`: generates a random secret for newly added names (same as `Create`) **and** deletes parameters for names removed since the previous deployment (not a no-op). Existing values are left untouched **unless the secret's `keyId` changed** (i.e. `kmsKeyArn` was added/changed/removed) — in that case it reads the current value (`GetParameter` with decryption) and rewrites it under the new key (`Overwrite: true`), so the value survives a key rotation and the handler's new key-scoped grant stays consistent
  - Granted `ssm:GetParameter`/`ssm:PutParameter`/`ssm:DeleteParameter`/`ssm:AddTagsToResource` scoped to the parameter ARN, plus `kms:Encrypt`/`kms:Decrypt` (scoped by the `kms:ViaService` condition to `ssm.{region}`) so it can create, read-when-re-keying, and re-encrypt SecureStrings under either the default `aws/ssm` key or a customer-managed key
  - Runs with an explicit 2-minute timeout (not Lambda's 3 s default): it handles every secret in the stack serially, and a slow cold start or throttled SSM retries would otherwise fail the custom resource and roll the deploy back
  - A single shared Lambda + `CustomResource` is created per stack; each secret is appended to the resource's `Parameters` list as `{ name, keyId? }` — the optional `keyId` carries the customer-managed KMS key ARN and is passed as `KeyId` on `PutParameter`

- **KMS encryption:** Uses the default `aws/ssm` managed KMS key (no custom key needed, $0/month). Set `kmsKeyArn` to encrypt with a **customer-managed key** instead: the bulk-init Custom Resource passes it as `KeyId` on `PutParameter`, the handler is granted `kms:Decrypt`/`Encrypt` on that specific key ARN, and the runtime `put()` re-specifies the key on overwrite (SSM would otherwise fall back to `aws/ssm`). Changing `kmsKeyArn` later re-encrypts the existing value (see the Update behavior above). The CMK's own key policy must permit the app's execution role.

- **Runtime permissions (the shared execution role, `this.executionRole`):**
  - `ssm:GetParameter` on the parameter ARN
  - `ssm:PutParameter` on the parameter ARN
  - Default `aws/ssm` key: `kms:Decrypt` **and** `kms:Encrypt` with a `kms:ViaService` condition restricting usage to `ssm.{region}.amazonaws.com`
  - Customer-managed key (`kmsKeyArn` set): `kms:Decrypt` **and** `kms:Encrypt` scoped to that specific key ARN, with **no** `ViaService` condition (see *KMS encryption* above). The CMK's own key policy must also permit this role.

## Serialization & Validation

When configured, the schema validates the original value before serialization. `put()` then checks that the value can be encoded as JSON and applies the size limit where applicable. The AWS runtime sends that JSON to SSM, and the AppSetting mock writes it under the setting ID without calling the original `toJSON(key)` again.

AppSetting writes preserve the JSON of other entries, including numeric literals such as `-0` and deeply nested values. New or updated entries can use compact JSON, but `settings.json` is still an object keyed by setting ID. This preservation does not extend to writes by the Secret mock or the Admin UI, which still re-encode the file. See [PR #1821](https://github.com/aws/cdk-blocks/pull/1821) and [issue #1825](https://github.com/aws/cdk-blocks/issues/1825).

The table below shows the AWS runtime (SSM) representation:

| Operation | Behavior |
|-----------|----------|
| `put()` store | `JSON.stringify(value)` |
| `get()` retrieve | `JSON.parse(stored)` with fallback to raw value |

**Tolerant reader:** `get()` wraps `JSON.parse()` in a try/catch. If parsing fails, the raw value is returned as-is. This fallback is load-bearing in two cases: (1) the CDK secret Lambda writes generated secrets as raw base64url strings (never JSON-stringified), and (2) legacy values written by older versions without `JSON.stringify`. Note: legacy values that happen to be valid JSON (e.g. `"123"`, `"true"`) will be parsed to their JSON type (number, boolean) — not returned as strings. Values written by `put()` round-trip correctly.

When `options.schema` is provided (any `StandardSchemaV1` implementation — Zod, Valibot, ArkType, etc.), the type parameter `T` is inferred from the schema and every `put()` validates the value at runtime before writing. Validation failures throw with `error.name = 'ValidationFailedException'`. When no schema is provided, `T` defaults to `string` with no runtime validation.

The 4 KB (4096 bytes) size limit applies to the **JSON-encoded** value of non-secret parameters, matching the SSM standard tier. Because `JSON.stringify()` adds overhead (e.g. 2 bytes for string quotes, escaping for special characters), the effective payload capacity is slightly less than 4096 bytes of raw content. Both the mock and the AWS runtime enforce this through the shared `assertValueWithinSizeLimit()` in `src/validation.ts`, which checks `Buffer.byteLength(serialized, 'utf8')` only when `!isSecret`, after schema validation and before the write; the AWS runtime throws `ValidationFailedException` without calling SSM. Secret (`SecureString`) parameters are auto-generated rather than taking a user-supplied value, so neither path size-checks them. Both paths do reject `put('')` on a secret, through the shared `assertSecretValueNotEmpty()` called just before the size check, because `get()` throws `ParameterNotFound` for an empty secret and the write would leave every later read failing. `src/parity.test.ts` runs the same `put()` cases against both paths.

Before the size check, both paths serialize through the shared `serializeValue()` in `src/validation.ts`. A value with no JSON representation (`JSON.stringify()` returns `undefined` for `undefined`, functions and symbols, and throws for bigints and circular objects) throws `ValidationFailedException` with a fixed message, for secret and non-secret settings alike, so nothing is written and no raw `TypeError` reaches the caller.

## Mock Implementation

- Values share `.cdk-blocks/local/data/settings.json`, keyed by the setting's `fullId`.
- Data persists across dev server restarts. Customers can wipe with `rm -rf .cdk-blocks/local/data .bb-data`.
- `get()` returns the stored value from disk, or the initial `value` from constructor if no file exists.
- `put()` writes the value to disk immediately.
- Schema validation on `put()` when configured, throws `ValidationFailedException`.
- Validates 4 KB serialized value size limit for non-secret parameters.
- Rejects values with no JSON representation with `ValidationFailedException`.
- `secret: true` behaves identically to non-secret (no encryption locally); `kmsKeyArn` is ignored in the mock.

### Mock vs AWS Behavior Differences

| Behavior Difference | Impact | Mitigation |
|------------|--------|------------|
| No KMS encryption for secrets | Secret values stored in plaintext on disk | Acceptable for local dev — real credentials should not be used in mock mode. Document the gap. |
| No SSM parameter versioning | Local overwrites are not versioned | No mitigation — versioning is not exposed in the API surface |
| No throughput limits (40 TPS for GetParameter) | Code that would be throttled in AWS succeeds locally | Document the gap; recommend sandbox testing for throughput-sensitive flows |
| Immediate consistency | Reads always reflect the latest write locally | No mitigation — SSM same-region reads are strongly consistent for GetParameter, so this is actually close to parity |
| No IAM enforcement | Permission errors only surface in AWS | No mitigation at mock level — IAM is handled by CDK grants automatically |
| Disk I/O vs SSM latency | Local ops are faster and never timeout | No mitigation needed — latency differences don't affect correctness |
| No parameter policies / expiration | Settings never expire locally | No mitigation — parameter policies are an advanced SSM feature outside scope |

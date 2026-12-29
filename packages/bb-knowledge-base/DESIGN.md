# KnowledgeBase — Design

Design document for KnowledgeBase. For usage, see [README.md](./README.md).

**Package:** `@aws-cdk-blocks/bb-knowledge-base`
**Type:** Primitive (new infrastructure)
**AWS Services:** Amazon Bedrock Knowledge Bases, S3, S3 Vectors

## Design Decisions

### D-KB-1: S3 Vectors over OpenSearch / Aurora pgvector

**Decision:** Use S3 Vectors (`AWS::S3Vectors::VectorBucket` + `CfnIndex`) as the vector store instead of OpenSearch Serverless or Aurora pgvector.

**Rationale:** S3 Vectors is fully serverless with no minimum cost, no cluster management, and pay-per-query pricing. OpenSearch Serverless has a ~$700/month baseline (2 OCUs minimum). Aurora pgvector requires a provisioned database. For a Building Block that should "just work" from zero scale, S3 Vectors is the only option that matches the AWS CDK Blocks philosophy of no idle cost.

### D-KB-2: Fire-and-forget ingestion

**Decision:** Trigger `StartIngestionJob` from a custom resource on Create/Update. Ingestion runs asynchronously — the deploy doesn't wait for the job it starts, only for a previous job that is still running (see resource 7 below).

**Rationale:** Ingestion can take minutes to hours depending on corpus size. Blocking `cdk deploy` until ingestion completes would make iterative development painful. Fire-and-forget means the deploy finishes quickly and ingestion happens in the background. The trade-off is that the knowledge base may return stale or empty results for a brief window after deploy. This is acceptable because the sync API below tells callers when the new job has finished.

**Resolution of the warm-up window:** The `isSynced()` / `waitUntilSynced()` sync API (see [README.md](./README.md#sync)) closes the gap left by fire-and-forget ingestion. Rather than blocking the deploy, callers poll the data source's ingestion-job status at runtime (`ListIngestionJobs` / `GetIngestionJob`) and gate on completion — keeping deploys fast while giving application code a reliable "is the KB synced with my latest data yet?" signal. `COMPLETE` → synced, `FAILED` → throws `IngestionFailedException` (with a stable message: the job's raw `failureReasons` are Bedrock service text that can name buckets, object keys or ARNs, so they are logged server-side and kept on the error's non-enumerable `cause`, never in the message that crosses the RPC wire), anything else (or no jobs yet) → not synced. This tracks *freshness*, not availability: `retrieve()` is always callable and serves the prior snapshot during a re-ingestion (it returns empty only during the initial pre-sync window, before the first ingestion completes). So `isSynced() === false` means "not yet synced with your latest data," never "unavailable."

**Embedding-propagation lag after `COMPLETE`:** `isSynced() === true` means the ingestion *job* reached `COMPLETE`. Per the Bedrock docs, for non-Aurora vector stores — and this BB uses S3 Vectors — newly-written embeddings can take a few minutes after `COMPLETE` before they are fully queryable. So `isSynced()` signals "the ingestion job finished," with a possible short embedding-propagation lag before the freshest chunks surface in `retrieve()` results.

**Source coverage (folder and imported `s3://`):** Both a local-folder source and an imported `s3://` URI create a BB-managed `CfnDataSource` and register its `DATA_SOURCE_ID` unconditionally, so the sync API tracks the ingestion job for either source type — `isSynced()` / `waitUntilSynced()` reflect that data source's most recent ingestion job in both cases. (For an `s3://` source the construct skips the `BucketDeployment` step, since the documents are expected to already be in the bucket, but it still creates the data source and fires the ingestion job — so sync is tracked the same way.) The only case with nothing to track is a handler whose config carries no `DATA_SOURCE_ID`: `isSynced()` then returns `true` immediately (treating "no managed data source" as synced). Deploying the stack injects the id and enables sync tracking.

### D-KB-3: Semantic chunking as default strategy

**Decision:** Default chunking strategy is `'semantic'` (breakpoint-based topic detection), not fixed-size.

**Rationale:** Semantic chunking produces higher-quality retrieval results by splitting at natural topic boundaries rather than arbitrary token counts. The breakpoint percentile threshold (default 95) can be tuned. Fixed-size chunking is available for customers who need deterministic chunk sizes or have very uniform document structure.

### D-KB-4: Titan Text Embeddings V2 with configurable dimensions

**Decision:** Use `amazon.titan-embed-text-v2:0` as the embedding model with a configurable output dimension (256, 512, or 1024; default 1024).

**Rationale:** Titan V2 is an AWS first-party model — no cross-account model access or marketplace subscription needed. It supports Matryoshka embeddings (variable output dimensions), letting customers trade accuracy for cost/storage. 1024 dimensions is the full-fidelity default; 256 is viable for cost-sensitive workloads with modest accuracy trade-off.

### D-KB-5: retrieve() only — no retrieveAndGenerate

**Decision:** KnowledgeBase exposes only `retrieve()` (vector search), not `retrieveAndGenerate()` (search + LLM answer).

**Rationale:** CDK Blocks already has a separate Agent Building Block that handles RAG orchestration (retrieve + generate). Baking generation into KnowledgeBase would create overlapping responsibilities. `retrieve()` is the primitive — it returns ranked chunks that the Agent or application code can feed into any LLM. This keeps KnowledgeBase single-purpose and composable.

### D-KB-5a: `asAgentTool()` returns a plain tool shape, and its filter is required

**Decision:** `asAgentTool(options)` returns a plain object shaped like `@aws-cdk-blocks/bb-agent`'s `ToolDefinition` (`description`, a zod `parameters` schema with a single `query`, `untrustedOutput: true`, `handler`). The metadata filter is never a tool input: a required `filter(context)` callback derives it from the agent's per-call tool context on every call. Returning `undefined` (an explicit `filter: () => undefined`) searches everything; a throw fails the call before Bedrock is queried.

**Rationale:** A filter the model can set is not an access control, and retrieved text is untrusted, so the safe composition is the one this method hard-codes. Making `filter` required means a multi-tenant app can't forget it, and a single-tenant app opts out visibly. Returning a structural shape (not importing `bb-agent`) keeps the dependency one-way: `bb-agent` already sits above the data blocks, and the Agent's `tool()` factory infers `TContext` from its `toolContextSchema` through the generic, so `context` is typed with no casts. `zod` is a runtime dependency for the tool's own input schema, the same library `bb-agent` uses for `ToolDefinition.parameters`. The CDK entry implements the method for real (it's in `SYNTH_SAFE_METHODS`) because tools may be declared at module top level; the returned handler calls the guarded `retrieve()`, so a search still can't run at synth.

### D-KB-6: Folder metadata via auto-generated sidecar files

**Decision:** During CDK synth, auto-generate `.metadata.json` sidecar files for documents in subfolders. Each sidecar sets a `folder` metadata attribute derived from the top-level subfolder name. Customer-provided sidecars take precedence and are never overwritten.

**Rationale:** Bedrock Knowledge Bases support document-level metadata via sidecar files, but customers shouldn't need to manually create them for the common case of folder-based categorization. Auto-generation means `retrieve({ filter: { folder: { equals: 'faq' } } })` works out of the box when documents are organized in `./knowledge/faq/`. The mock implementation mirrors this behavior by reading sidecar files and falling back to directory-structure-based folder metadata.

### D-KB-7: nonFilterableMetadataKeys for internal Bedrock keys

**Decision:** The S3 Vectors index is configured with `nonFilterableMetadataKeys: ['AMAZON_BEDROCK_TEXT', 'AMAZON_BEDROCK_METADATA']`.

**Rationale:** Bedrock injects internal metadata keys (`AMAZON_BEDROCK_TEXT` for chunk content, `AMAZON_BEDROCK_METADATA` for source location) into every vector record. These are large string values that should not be indexed for filtering — they would waste storage and slow down filter queries. Marking them non-filterable excludes them from the filter index while keeping them available for retrieval.

### D-KB-8: Browser stub throws immediately

**Decision:** The `index.browser.ts` entry point throws `BrowserNotSupportedException` on construction.

**Rationale:** KnowledgeBase requires Bedrock API access (AWS runtime) or filesystem reads (mock). Neither is available in the browser. Throwing at construction — not at `retrieve()` time — gives developers an immediate, clear error message guiding them to use server actions, API routes, or Lambda handlers. This follows the same pattern as other server-only Building Blocks.

The method stubs are consistent with construction: `retrieve()`, `asAgentTool()`, `isSynced()`, and `waitUntilSynced()` **all** throw `BrowserNotSupportedException` as well (none silently no-ops or returns a fake "synced"). So the browser layer's sync contract matches `retrieve()` — completing the picture across all three layers: mock is always synced (`isSynced()` returns `true`, `waitUntilSynced()` resolves immediately; see the table below), AWS polls the real ingestion job, and browser throws for the data *and* sync methods alike.

### D-KB-9: Raw `s3.Bucket` for the data bucket (not the `FileBucket` Building Block)

**Decision:** Provision the data bucket with a raw `aws-cdk-lib/aws-s3` `s3.Bucket` rather than the `FileBucket` Building Block, even though `FileBucket` exists for "an app needs an S3 bucket" use cases.

**Rationale:** Bedrock ingestion assumes an IAM role that must **read** the data bucket, and the Knowledge Base / Data Source wiring needs low-level bucket primitives that `FileBucket` intentionally does not expose:

- **`bucketArn`** — fed verbatim into `CfnDataSource.s3Configuration.bucketArn`.
- **`grantRead(role)`** — grants the Bedrock service-principal role read access with the exact resource scoping CDK generates.
- **`enforceSSL: true`** — required posture for the bucket policy.
- **`PhysicalName.GENERATE_IF_NEEDED`** — a CDK-generated name so the bucket can be referenced cross-construct (and, for an imported `s3://` source, swapped for `Bucket.fromBucketName`) without the caller having to name it.

`FileBucket` is a higher-level, app-facing abstraction (presigned uploads, client access patterns) and does not surface these primitives. Reaching for the raw L2 here keeps the Bedrock IAM grant precise and avoids bending `FileBucket` into an infrastructure role it was not designed for.

### D-KB-10: S3 Vectors resources mirror the data bucket's removal policy

**Decision:** Apply a removal policy to the S3 Vectors L1 resources (`s3vectors.CfnVectorBucket` + `s3vectors.CfnIndex`), computed from the **same** `destroy` signal that drives the data bucket.

**Rationale:** Unlike the L2 `s3.Bucket` — which defaults to `RETAIN` and supports `autoDeleteObjects` — these L1 resources rely solely on their CloudFormation `DeletionPolicy`, whose default is `Delete`. Left unmanaged they are inconsistent with the data bucket on teardown. So:

- `removalPolicy: 'destroy'` (or sandbox mode with no explicit policy) → `RemovalPolicy.DESTROY` → `DeletionPolicy: Delete`. The vector bucket + index are dropped alongside the (auto-emptied) data bucket.
- otherwise → `RemovalPolicy.RETAIN` → `DeletionPolicy: Retain`, matching the data bucket's `RETAIN`-by-default posture so customer data is never silently destroyed.

`applyRemovalPolicy()` sets both `DeletionPolicy` and `UpdateReplacePolicy`. There is no `autoDeleteObjects` equivalent for S3 Vectors, but a vector bucket deleted by CloudFormation is removed with its contents, so no manual emptying step is needed for the vector store.

### D-KB-11: Teardown caveat — the stack-level `RemovalPolicies` aspect cannot auto-empty the data bucket

**Decision:** For a clean teardown, pass `removalPolicy: 'destroy'` to the KnowledgeBase (or run in sandbox mode) rather than relying solely on a stack-level `RemovalPolicies.of(stack).destroy()` aspect.

**Rationale:** The stack-level aspect flips every resource's `DeletionPolicy` to `Delete`, **but it cannot enable `autoDeleteObjects`** on a bucket — `autoDeleteObjects` is a constructor behavior (it provisions a custom resource + Lambda that empties the bucket on delete), not a CloudFormation attribute an aspect can toggle after the fact. Consequence: if you rely solely on the stack-level aspect and do **not** pass `removalPolicy: 'destroy'` to the KnowledgeBase, the data bucket's `DeletionPolicy` becomes `Delete` but it still has objects in it, so CloudFormation's `DELETE` fails with `BucketNotEmpty` and the teardown stalls. Passing `removalPolicy: 'destroy'` (or running in sandbox mode) pairs `RemovalPolicy.DESTROY` with `autoDeleteObjects` on the data bucket and `DeletionPolicy: Delete` on the S3 Vectors resources (see D-KB-10), so the bucket is emptied and every resource is removed without manual intervention.

### D-KB-12: retrieve() paces calls after a throttle, for a limited time

**Decision:** The client behind `retrieve()` uses the SDK's adaptive retry, wrapped by `QuietResetRetryStrategy` (`src/retry.ts`), which starts a new adaptive strategy once 30 seconds have passed without a throttle and no call is waiting. A throttled call is tried up to 4 times.

**Rationale:** The Bedrock `Retrieve` quota counts requests per second for the whole account, so parallel searches can exceed it.

- **Not `standard` retry.** Under sustained overload its retries exceed the quota as well and use up the client's retry budget. More attempts do not help: in a model of the service, 100 parallel calls against a quota of 10 per second fail about two times in three.
- **Not plain `adaptive` retry.** Its rate limiter stays on for the life of the process after one throttle and lets about one call through at a time, so five parallel calls take seconds even an hour later.
- **Four attempts.** After a reset, a burst above the quota is not paced until its first throttle. In a model of the service, about 1% more of such calls failed with three attempts than with plain `adaptive`; with four, fewer fail.

The client that `isSynced()` uses keeps plain `adaptive` retry: it polls one call at a time, which the limiter does not delay.

## Infrastructure (CDK)

Creates the following resources:

1. **S3 Data Bucket** — Stores source documents. Created new for local folder sources; imported via `Bucket.fromBucketName` for `s3://` URI sources. Block public access enabled, SSE-S3 encryption. Removal policy defaults to CDK's default (`RETAIN`) — the bucket and its documents are preserved on `cdk destroy` — unless `removalPolicy: 'destroy'` is set or the stack is in sandbox mode (`sandboxMode` context), in which case it becomes `DESTROY` with `autoDeleteObjects` enabled.

2. **S3 Vectors VectorBucket + Index** — Serverless vector store for embeddings. Index configured with `float32` data type, cosine distance metric, and configurable dimensions (default 1024). `AMAZON_BEDROCK_TEXT` and `AMAZON_BEDROCK_METADATA` marked as non-filterable metadata keys. On teardown these two L1 resources mirror the data bucket's removal policy — `DeletionPolicy: Delete` when `removalPolicy: 'destroy'` (or sandbox mode), `Retain` otherwise — so they are dropped alongside the data bucket instead of being left behind (see D-KB-10).

3. **IAM Role** — Assumed by `bedrock.amazonaws.com` (scoped via `aws:SourceAccount`). Grants: S3 read on data bucket, S3 Vectors CRUD on vector bucket/index, `bedrock:InvokeModel` on Titan V2 (both inference profile and foundation model ARNs).

4. **CfnKnowledgeBase** — Bedrock Knowledge Base with `VECTOR` type, Titan V2 embedding model, S3 Vectors storage configuration (referencing the index ARN).

5. **CfnDataSource** — Connects the S3 data bucket to the knowledge base. Includes chunking configuration mapped from `ChunkingConfig` options. Supports `inclusionPrefixes` for S3 URI sources with a path component.

6. **BucketDeployment** — Syncs local folder contents to S3 (folder source only). Includes auto-generated `.metadata.json` sidecar files layered as a second source asset.

7. **StartIngestion (`Custom::BlocksKnowledgeBaseIngestion`)** — Starts a Bedrock ingestion job on Create/Update, through the stack's one ingestion `cr.Provider` (shared by every knowledge base in the stack, `ingestion-starter.ts`). Ingestion runs asynchronously: the resource does not wait for the job it starts. Depends on both the data source and bucket deployment (when present) so documents are in S3 before ingestion starts. For a local folder source the resource's `Description` property carries a fingerprint of the uploaded content (the documents plus the generated sidecars, hashed with `cdk.FileSystem.fingerprint`). A content change changes the resource's properties, so CloudFormation sends an Update and a new job starts; unchanged content keeps the template identical, so no job starts. The fingerprint goes in the job's `description` rather than `clientToken` because Bedrock treats a repeated token as a retry of the earlier job, so reverting to earlier content would not re-ingest. An `s3://` source has no fingerprint, so its job starts only when the KB or data source changes.

   Bedrock runs one ingestion job per data source at a time and refuses `StartIngestionJob` while one is `STARTING`, `IN_PROGRESS` or `STOPPING`. A fire-once `AwsCustomResource` therefore failed a deploy made during the previous job, and its rollback (an Update with the old properties, which calls `StartIngestionJob` again) failed too, leaving the stack in `UPDATE_ROLLBACK_FAILED`. So `onEvent` calls nothing and returns the stable physical id `<kb>-<ds>-ingest` and the time the wait began. `isComplete`, polled every 30 s by the provider's Step Functions waiter, lists the data source's newest jobs; while one runs it answers not complete. Once none runs it starts the job and completes, and it retries a `ConflictException` (a job started in between) or throttling of either call. After `MaxWaitSeconds` (45 minutes) of waiting or retrying it completes without a job, inside the provider's `totalTimeout` (one hour), so a deploy never fails on Bedrock's job timing. CloudFormation then records the new fingerprint as applied, so a later deploy of the same content starts no job. The resource's `IngestionStatus` attribute, exposed as a stack output per knowledge base, makes that visible: `STARTED: …`, or `NOT_STARTED: …` with the reason and the `aws bedrock-agent start-ingestion-job` command (also logged as a warning). Failing the resource instead would let the next deploy retry, but its rollback waits for the same job and could time out too, ending in `UPDATE_ROLLBACK_FAILED`. Any other error fails the deploy. Only `isComplete` has IAM rights: `bedrock:ListIngestionJobs` and `bedrock:StartIngestionJob` on the stack's knowledge bases. Every function logs to a log group the stack owns, with the stack's log retention, and the waiter role's trust is scoped to the stack account (`scopeProviderWaiterTrust`). Upgrading from the `Custom::AWS` resource replaces it: the new resource is created (and waits for a running job) and the old one is deleted, which calls nothing.

**Handler config** (registered via `registerConfig`, surfaced to the runtime as env vars): `BLOCKS_{FULLID}_KB_ID`, `BLOCKS_{FULLID}_DATA_SOURCE_ID` (the data source id drives the `isSynced()` / `waitUntilSynced()` sync checks)
**IAM grants to handler:** `bedrock:Retrieve`, `bedrock:GetIngestionJob`, `bedrock:ListIngestionJobs` on the knowledge base ARN (the ingestion-job actions back the sync checks; the data source and its ingestion jobs are sub-resources of the KB ARN)

## Mock Implementation

- Documents read from the local folder specified in `options.source` (must be a relative path within the project).
- Text files chunked per the configured strategy: `'fixed'` uses overlapping word windows (`chunkSize` words, `chunkOverlap` percent overlap), `'none'` keeps each document whole, and `'semantic'`/`'hierarchical'` split on blank-line paragraphs. Chunks under 20 characters are dropped (except the final `'fixed'` window).
- Relevance scoring via TF-IDF (term frequency–inverse document frequency) — not real embeddings. Algorithm: tokenize → normalized TF → smoothed IDF (`log((N+1)/(df+1)) + 1`) → scores normalized to [0, 1].
- Chunks cached to `.cdk-blocks/local/data/{fullId}/chunks.json` via `getMockDataDir()` from core. Data persists across dev server restarts. Wipe with `rm -rf .cdk-blocks/local/data .bb-data`.
- Folder metadata derived from directory structure (top-level subfolder name). Customer-provided `.metadata.json` sidecar files take precedence. The mock reads string attributes in both Bedrock formats: `"key": "value"` and `"key": { "value": { "type": "STRING", "stringValue": "value" } }`. It drops number, boolean, and list attributes.
- Metadata filtering via in-memory equality check with AND semantics. A chunk that lacks a filtered key never matches. The filter's shape is checked first by `validateRetrieveFilter()` in `src/validation.ts`, which the AWS entry and `asAgentTool()` share, so a malformed filter fails with `KnowledgeBaseValidationError` on both runtimes. The same file holds `validateRetrieveQuery()` and the two Bedrock request limits both runtimes enforce before searching: a query of at most 20,000 characters (`KnowledgeBaseQuery.text`) and filter keys of 1 to 100 characters (`FilterAttribute.key`). The checks count by Unicode code point, which never outnumbers UTF-16 code units, so they never reject what Bedrock accepts.
- Supported formats: `.md`, `.txt`, `.html`, `.htm`, `.csv`, `.json`.
- S3 URI sources throw `InvalidSourceConfigException` — they require AWS infrastructure not available locally.

### Mock vs AWS Behavior Differences

| Behavior Difference | Impact | Mitigation |
|------------|--------|------------|
| TF-IDF scoring vs Bedrock embeddings | Relevance ranking differs — keyword-based vs semantic | Scores are relative within each environment. API contract is identical. Recommend sandbox testing for retrieval quality tuning |
| No PDF/DOCX support in mock | Documents in binary formats are skipped locally | Document the gap; these formats work on AWS where Bedrock handles parsing |
| Paragraph chunking vs Bedrock strategies | Chunk boundaries differ between mock and production | Partial — the mock honors `'fixed'` (word windows from `chunkSize`/`chunkOverlap`) and `'none'`, but approximates `'semantic'` and `'hierarchical'` with blank-line paragraph splitting (`breakpointPercentile` is ignored) |
| No ingestion pipeline | Documents are indexed synchronously on first `retrieve()` | No mitigation — the mock doesn't need async ingestion. First call may be slower due to indexing |
| Result `source` format | Locally `source` is the path relative to the source folder; on AWS it is the `s3://<bucket>/<key>` URI by default | Set `sourceFormat: 'relative'` to get the relative key on AWS too (bucket and `s3://` prefix path dropped), the same value the mock returns |
| No IAM enforcement | Permission errors only surface in AWS | No mitigation — IAM is handled by CDK grants automatically |
| Immediate consistency | New documents appear instantly vs async ingestion in AWS | No mitigation — eventual consistency in AWS is inherent to the Bedrock ingestion pipeline |
| Unconditional mock sync | `isSynced()` always returns `true` (and `waitUntilSynced()` resolves immediately) — even for an `s3://` source that `retrieve()` rejects with `InvalidSourceConfigException`. Local sync state is therefore NOT a proxy for a working local `retrieve()` on `s3://` sources — the inverse of the production contract, where `isSynced() === true` implies `retrieve()` is queryable | No mitigation — local has no async ingestion to wait on, so sync is a no-op. `s3://` sources require AWS infrastructure; validate them in sandbox/production where sync state genuinely reflects queryability |

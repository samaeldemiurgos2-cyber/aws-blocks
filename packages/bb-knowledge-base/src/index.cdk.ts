// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as s3vectors from 'aws-cdk-lib/aws-s3vectors';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BuildingBlockScope, DEFAULT_NODE_RUNTIME, registerConfig, synthGuard } from '@aws-cdk-blocks/core/cdk';
import {
	keepProviderLogGroupsOwned,
	markAddedChildrenBlocksOwned,
	scopeProviderWaiterTrust,
	sourceScopedConditions,
} from '@aws-cdk-blocks/core/cdk/internal';
import type { ScopeParent } from '@aws-cdk-blocks/core';
import type { KnowledgeBaseOptions, ChunkingConfig, KnowledgeBaseAgentTool, KnowledgeBaseAgentToolOptions } from './types.js';
import { createAgentTool } from './agent-tool.js';
import { normalizeSourceFormat } from './normalize.js';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';

export type {
	KnowledgeBaseOptions, SourceConfig, SourceFormat,
	ChunkingConfig, ChunkingStrategy,
	RetrieveOptions, RetrieveResult,
	MetadataFilter, WaitUntilSyncedOptions,
	IngestionFailureCause,
	KnowledgeBaseAgentToolOptions, KnowledgeBaseAgentTool, KnowledgeBaseAgentToolResult,
} from './types.js';
import { BB_NAME } from './version.js';
import { INGESTION_MAX_WAIT_SECONDS, INGESTION_STARTER_SOURCE } from './ingestion-starter.js';
export { KnowledgeBaseErrors } from './errors.js';

// ── Env var helpers ────────────────────────────────────────────────────────

const ENV_SANITIZE = /[^A-Z0-9]/g;

// Env var names must be [A-Z0-9_]. The fullId may contain hyphens/dots (e.g., "my-app.docs").
function envKey(fullId: string, suffix: string): string {
	return `BLOCKS_${fullId.toUpperCase().replace(ENV_SANITIZE, '_')}_${suffix}`;
}

// ── Chunking config builder ────────────────────────────────────────────────

/**
 * Convert the CDK Blocks `ChunkingConfig` to the Bedrock `ChunkingConfigurationProperty`.
 * Maps strategy names and default values to the Bedrock-specific format.
 */
function buildChunkingConfig(config?: ChunkingConfig): bedrock.CfnDataSource.ChunkingConfigurationProperty {
	const strategy = config?.strategy ?? 'semantic';

	switch (strategy) {
		case 'none':
			return { chunkingStrategy: 'NONE' };

		case 'fixed':
			return {
				chunkingStrategy: 'FIXED_SIZE',
				fixedSizeChunkingConfiguration: {
					maxTokens: config?.chunkSize ?? 300,
					overlapPercentage: config?.chunkOverlap ?? 20,
				},
			};

		case 'hierarchical':
			return {
				chunkingStrategy: 'HIERARCHICAL',
				hierarchicalChunkingConfiguration: {
					levelConfigurations: [
						{ maxTokens: 1500 },
						{ maxTokens: 300 },
					],
					overlapTokens: 60,
				},
			};

		case 'semantic':
		default:
			return {
				chunkingStrategy: 'SEMANTIC',
				semanticChunkingConfiguration: {
					breakpointPercentileThreshold: config?.breakpointPercentile ?? 95,
					bufferSize: 0,
					maxTokens: 300,
				},
			};
	}
}

// ── Sidecar metadata generation ────────────────────────────────────────────

const SUPPORTED_DOC_EXTENSIONS = new Set([
	'.md', '.txt', '.html', '.htm', '.csv', '.json',
	'.pdf', '.doc', '.docx', '.xls', '.xlsx',
]);

/**
 * Walk a directory tree recursively, returning all file paths.
 */
function walkDir(dir: string): string[] {
	const files: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...walkDir(fullPath));
		} else if (entry.isFile()) {
			files.push(fullPath);
		}
	}
	return files;
}

/**
 * Generate `.metadata.json` sidecar files for documents that don't already have
 * one. Sidecars are written to a temp directory mirroring the source tree so they
 * can be layered on top via an additional `Source.asset()`.
 *
 * Each sidecar follows the Bedrock metadata file format and sets a `folder`
 * attribute derived from the document's parent directory. Documents at the source
 * root (no subfolder) get no sidecar since there's no folder to tag.
 *
 * @returns The temp directory path, or `undefined` if no sidecars were generated.
 */
function generateMetadataSidecars(sourceDir: string): string | undefined {
	const resolved = path.resolve(sourceDir);
	const allFiles = walkDir(resolved);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocks-kb-sidecars-'));
	let generated = 0;

	for (const filePath of allFiles) {
		const ext = path.extname(filePath).toLowerCase();
		if (!SUPPORTED_DOC_EXTENSIONS.has(ext)) continue;

		// Skip .metadata.json sidecar files — they are metadata, not documents
		if (filePath.endsWith('.metadata.json')) continue;

		// Skip if the customer already provides their own sidecar
		const sidecarPath = filePath + '.metadata.json';
		if (fs.existsSync(sidecarPath)) continue;

		const relPath = path.relative(resolved, filePath);
		const relDir = path.dirname(relPath);

		// Root-level files have no folder to tag — skip
		if (relDir === '.') continue;

		const folder = relDir.replace(/\\/g, '/').split('/')[0];
		const sidecar = {
			metadataAttributes: {
				folder: {
					value: { type: 'STRING' as const, stringValue: folder },
				},
			},
		};

		const outPath = path.join(tempDir, relPath + '.metadata.json');
		fs.mkdirSync(path.dirname(outPath), { recursive: true });
		fs.writeFileSync(outPath, JSON.stringify(sidecar, null, 2));
		generated++;
	}

	if (generated === 0) {
		fs.rmSync(tempDir, { recursive: true, force: true });
		return undefined;
	}

	return tempDir;
}

// ── CDK KnowledgeBase ──────────────────────────────────────────────────────

/**
 * CDK infrastructure for KnowledgeBase. Provisions all AWS resources needed
 * for semantic document retrieval via Amazon Bedrock Knowledge Bases.
 *
 * **Resources created:**
 * 1. S3 data bucket — stores source documents (or imports existing bucket for S3 URI sources)
 * 2. S3 Vectors vector bucket + index — serverless vector store for embeddings
 * 3. IAM role — assumed by Bedrock to read documents, invoke embedding model, and manage vectors
 * 4. Bedrock CfnKnowledgeBase — with Amazon Titan Text Embeddings V2
 * 5. Bedrock CfnDataSource — connects the data bucket to the knowledge base
 * 6. BucketDeployment — syncs local folder contents to S3 (folder source only)
 * 7. Custom resource — starts an ingestion job on Create/Update once none is running (doesn't wait for the job it starts)
 *
 * **Environment variables injected into the handler:**
 * - `BLOCKS_{FULLID}_KB_ID` — Bedrock Knowledge Base ID (used by the AWS runtime)
 * - `BLOCKS_{FULLID}_DATA_SOURCE_ID` — Bedrock data source ID (used by `isSynced()` / `waitUntilSynced()`)
 *
 * **IAM grants to the handler:**
 * - `bedrock:Retrieve` — query the knowledge base at runtime
 * - `bedrock:GetIngestionJob`, `bedrock:ListIngestionJobs` — poll ingestion-job sync status
 *
 * @param scope - Parent scope.
 * @param id - Unique identifier within the scope.
 * @param options - Knowledge base configuration (source, chunking, embedding dimensions, description).
 */
export class KnowledgeBase extends BuildingBlockScope {
	private readonly kbDescription?: string;

	constructor(scope: ScopeParent, id: string, options: KnowledgeBaseOptions) {
		super(id, { parent: scope, bbName: BB_NAME, vpc: { interfaceEndpoints: [ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME] } });
		this.kbDescription = options.description;
		// Runtime-only option; validated here so an unsupported value fails at synth.
		normalizeSourceFormat(options.sourceFormat);

		const dimensions = options.embeddingDimensions ?? 1024;

		// ── 1. S3 Data Bucket ──────────────────────────────────────────────

		// Removal: an explicit `removalPolicy` from the customer always takes
		// precedence; otherwise follow the stack-wide `defaults` (sandbox →
		// DESTROY + autoDeleteObjects so a teardown fully cleans up without
		// manual bucket emptying; production → RETAIN). Computed up-front because
		// it also drives the S3 Vectors resources' deletion policy (section 2) —
		// keeping the data bucket and the vector store in sync on teardown.
		const destroy =
			options.removalPolicy === 'destroy' ||
			(options.removalPolicy === undefined && this.defaults.removalPolicy === cdk.RemovalPolicy.DESTROY);

		let dataBucket: s3.IBucket;
		let inclusionPrefixes: string[] | undefined;

		if (typeof options.source === 'string' && options.source.startsWith('s3://')) {
			// Existing S3 bucket — import by name, skip BucketDeployment.
			let parsedUrl: URL;
			try {
				parsedUrl = new URL(options.source);
			} catch {
				throw new Error(`Invalid S3 URI: ${options.source}. Expected format: s3://bucket-name/optional/prefix`);
			}
			const bucketName = parsedUrl.hostname;
			const prefix = parsedUrl.pathname.slice(1); // remove leading /
			if (prefix && !prefix.endsWith('/') && /\.\w{1,5}$/.test(prefix)) {
				console.warn(
					`[KnowledgeBase] S3 source "${options.source}" looks like a file path. ` +
					`If this is a folder prefix, consider adding a trailing slash.`
				);
			}
			// Note: Imported buckets have limitations — cross-account access requires
			// explicit bucket policies, and some operations (like enabling versioning
			// or lifecycle rules) cannot be configured on imported buckets.
			dataBucket = s3.Bucket.fromBucketName(this, 'ExistingData', bucketName);
			if (prefix) {
				inclusionPrefixes = [prefix.endsWith('/') ? prefix : prefix + '/'];
			}
		} else {
			dataBucket = new s3.Bucket(this, 'Data', {
				bucketName: cdk.PhysicalName.GENERATE_IF_NEEDED,
				blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
				encryption: s3.BucketEncryption.S3_MANAGED,
				enforceSSL: true,
				removalPolicy: destroy
					? cdk.RemovalPolicy.DESTROY
					: options.removalPolicy === 'retain'
						? cdk.RemovalPolicy.RETAIN
						: undefined,
				autoDeleteObjects: destroy,
			});
		}

		// ── 2. S3 Vectors Bucket + Index ──────────────────────────────────
		// S3 Vectors is a dedicated service (AWS::S3Vectors::*) for serverless
		// vector storage — distinct from regular S3 buckets.

		const vectorBucket = new s3vectors.CfnVectorBucket(this, 'VectorBucket', {});

		const vectorIndexName = `${this.fullId}-idx`.toLowerCase().replace(/[^a-z0-9.-]/g, '-');
		const vectorIndex = new s3vectors.CfnIndex(this, 'VectorIndex', {
			vectorBucketArn: vectorBucket.attrVectorBucketArn,
			indexName: vectorIndexName,
			dataType: 'float32',
			dimension: dimensions,
			distanceMetric: 'cosine',
			metadataConfiguration: {
				nonFilterableMetadataKeys: ['AMAZON_BEDROCK_TEXT', 'AMAZON_BEDROCK_METADATA'],
			},
		});

		// Mirror the data bucket's teardown behavior on the S3 Vectors L1
		// resources. Unlike the L2 s3.Bucket — which defaults to RETAIN and can
		// auto-empty via autoDeleteObjects — these CfnVectorBucket/CfnIndex
		// resources rely solely on their CloudFormation DeletionPolicy (default:
		// Delete). Without an explicit policy they'd be inconsistent with the
		// data bucket on teardown. applyRemovalPolicy sets both DeletionPolicy
		// and UpdateReplacePolicy. RETAIN by default (parity with the data
		// bucket); DELETE only when a `removalPolicy:'destroy'` / sandbox
		// teardown is requested, so the vector store is dropped alongside it.
		const vectorRemovalPolicy = destroy ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;
		vectorBucket.applyRemovalPolicy(vectorRemovalPolicy);
		vectorIndex.applyRemovalPolicy(vectorRemovalPolicy);

		// ── 3. IAM Role for Bedrock ────────────────────────────────────────
		// Trust is limited to Bedrock knowledge bases in this account and region:
		// aws:SourceAccount pins the account, aws:SourceArn matches any knowledge
		// base ARN there. The wildcard names no concrete knowledge base, so the role
		// does not depend on the CfnKnowledgeBase that assumes it.
		const stack = cdk.Stack.of(this);
		const bedrockRole = new iam.Role(this, 'BedrockRole', {
			assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com', {
				conditions: sourceScopedConditions(stack, 'bedrock', 'knowledge-base/*'),
			}),
		});

		dataBucket.grantRead(bedrockRole);

		// S3 Vectors permissions for Bedrock to manage embeddings
		bedrockRole.addToPolicy(new iam.PolicyStatement({
			actions: [
				's3vectors:CreateIndex',
				's3vectors:GetIndex',
				's3vectors:ListIndexes',
				's3vectors:PutVectors',
				's3vectors:GetVectors',
				's3vectors:DeleteVectors',
				's3vectors:QueryVectors',
			],
			resources: [
				vectorBucket.attrVectorBucketArn,
				vectorIndex.attrIndexArn,
			],
		}));

		// Grant InvokeModel on both the inference profile ARN and the foundation
		// model ARN — Bedrock may resolve the model through either path depending
		// on region and account configuration.
		bedrockRole.addToPolicy(new iam.PolicyStatement({
			actions: ['bedrock:InvokeModel'],
			resources: [
				cdk.Stack.of(this).formatArn({
					service: 'bedrock',
					resource: 'inference-profile',
					resourceName: 'amazon.titan-embed-text-v2:0',
					arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
				}),
				// Foundation model ARNs have no account ID: arn:aws:bedrock:REGION::foundation-model/MODEL
				`arn:aws:bedrock:${cdk.Stack.of(this).region}::foundation-model/amazon.titan-embed-text-v2:0`,
			],
		}));

		// ── 4. Bedrock Knowledge Base ──────────────────────────────────────

		const knowledgeBase = new bedrock.CfnKnowledgeBase(this, 'KB', {
			name: this.fullId,
			roleArn: bedrockRole.roleArn,
			description: options.description ?? `Knowledge base for ${this.fullId}`,
			knowledgeBaseConfiguration: {
				type: 'VECTOR',
				vectorKnowledgeBaseConfiguration: {
					// Foundation model ARNs omit the account ID (double colon ::)
					embeddingModelArn: `arn:aws:bedrock:${cdk.Stack.of(this).region}::foundation-model/amazon.titan-embed-text-v2:0`,
					embeddingModelConfiguration: {
						bedrockEmbeddingModelConfiguration: {
							dimensions,
						},
					},
				},
			},
			storageConfiguration: {
				type: 'S3_VECTORS',
				s3VectorsConfiguration: {
					// CFN S3VectorsConfiguration uses oneOf: { IndexArn } | { VectorBucketArn, IndexName }.
					// Providing all three violates the oneOf constraint — use IndexArn only.
					indexArn: vectorIndex.attrIndexArn,
				},
			},
		});
		// Bedrock validates that the role has s3vectors permissions at KB creation
		// time. CDK puts addToPolicy() statements in a separate AWS::IAM::Policy
		// resource, so the KB's implicit Ref-based dependency on the Role is not
		// enough — we must wait for the Policy resource as well.
		knowledgeBase.node.addDependency(bedrockRole);

		// ── 5. Data Source ─────────────────────────────────────────────────

		const dataSource = new bedrock.CfnDataSource(this, 'DataSource', {
			name: `${this.fullId}-source`,
			knowledgeBaseId: knowledgeBase.attrKnowledgeBaseId,
			dataSourceConfiguration: {
				type: 'S3',
				s3Configuration: {
					bucketArn: dataBucket.bucketArn,
					...(inclusionPrefixes && { inclusionPrefixes }),
				},
			},
			vectorIngestionConfiguration: {
				chunkingConfiguration: buildChunkingConfig(options.chunking),
			},
		});
		dataSource.addDependency(knowledgeBase);

		// ── 6. BucketDeployment (local folder source only) ────────────────
		// Only deploy when source is a local folder path (not an S3 URI).
		// Dependency on dataSource ensures the Bedrock data source exists
		// before files land in S3 — otherwise ingestion might miss them.

		let deployment: s3deploy.BucketDeployment | undefined;
		// Fingerprint of the uploaded content (documents plus generated sidecars).
		// It goes into the StartIngestion call below so a content change changes
		// that resource's properties and CloudFormation starts a new ingestion job.
		let contentFingerprint: string | undefined;
		if (typeof options.source === 'string' && !options.source.startsWith('s3://')) {
			const resolvedSource = path.resolve(options.source);
			const sources: s3deploy.ISource[] = [s3deploy.Source.asset(resolvedSource)];
			const fingerprints = [cdk.FileSystem.fingerprint(resolvedSource)];

			// Generate .metadata.json sidecars for documents missing them.
			// Sidecars go to a temp dir layered on top so customer-provided
			// sidecars are never overwritten (BucketDeployment merges sources
			// in order, but we already skip files that have a sidecar).
			const sidecarDir = generateMetadataSidecars(resolvedSource);
			if (sidecarDir) {
				sources.push(s3deploy.Source.asset(sidecarDir));
				fingerprints.push(cdk.FileSystem.fingerprint(sidecarDir));
			}
			contentFingerprint = fingerprints.join('-');

			deployment = new s3deploy.BucketDeployment(this, 'Deploy', {
				sources,
				destinationBucket: dataBucket,
			});
			deployment.node.addDependency(dataSource);
		}

		// ── 7. Ingestion trigger ─────────────────────────────────────────
		// A provider-backed custom resource starts an ingestion job on Create/Update,
		// once no previous job is running. It does not wait for the job it starts:
		// ingestion runs asynchronously.

		// Stable physical resource ID (`<kb>-<ds>-ingest`, set by the handler):
		// CloudFormation sends an Update only when the call's parameters change. For a local folder the parameters carry the content
		// fingerprint as the job description, so adding, editing or deleting a document
		// starts a new job, and a deploy with unchanged documents leaves the template
		// (and the index) as it is. An s3:// source has no fingerprint: its jobs start
		// only when the KB or data source changes.
		const ingestionParameters = {
			knowledgeBaseId: knowledgeBase.attrKnowledgeBaseId,
			dataSourceId: dataSource.attrDataSourceId,
			...(contentFingerprint && { description: `CDK Blocks deploy of content ${contentFingerprint}`.substring(0, 200) }),
		};
		const ingestion = sharedIngestionProvider(cdk.Stack.of(this), this.defaults.logRetention);
		ingestion.addKnowledgeBaseArn(
			cdk.Stack.of(this).formatArn({
				service: 'bedrock',
				resource: 'knowledge-base',
				resourceName: knowledgeBase.attrKnowledgeBaseId,
				arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
			}),
		);
		// Waits for a running ingestion job (Bedrock runs one per data source at a
		// time) instead of failing on it, so neither a redeploy nor its rollback can
		// collide with the previous deploy's job (`ingestion-starter.ts`).
		const startIngestion = new cdk.CustomResource(this, 'StartIngestion', {
			serviceToken: ingestion.serviceToken,
			resourceType: INGESTION_RESOURCE_TYPE,
			properties: {
				KnowledgeBaseId: ingestionParameters.knowledgeBaseId,
				DataSourceId: ingestionParameters.dataSourceId,
				...(ingestionParameters.description ? { Description: ingestionParameters.description } : {}),
				MaxWaitSeconds: String(INGESTION_MAX_WAIT_SECONDS),
			},
		});

		startIngestion.node.addDependency(dataSource);
		if (deployment) {
			startIngestion.node.addDependency(deployment);
		}

		// A deploy that gave up waiting succeeds without a job, and deploying the
		// same documents again sends no Update. Show that in the stack outputs.
		new cdk.CfnOutput(this, 'IngestionStatus', {
			value: startIngestion.getAttString('IngestionStatus'),
			description: 'Whether the last deploy that changed the documents started an ingestion job',
		});

		// ── 8. Handler config (read by the AWS runtime) ───────────────────
		// Registered via registerConfig (not addEnvironment) so the runtime can
		// locate the Bedrock resources. KB_ID drives retrieve(); DATA_SOURCE_ID
		// drives the isSynced()/waitUntilSynced() ingestion-sync checks.

		registerConfig(this, envKey(this.fullId, 'KB_ID'), knowledgeBase.attrKnowledgeBaseId);
		registerConfig(this, envKey(this.fullId, 'DATA_SOURCE_ID'), dataSource.attrDataSourceId);

		// ── 9. Handler IAM grants ─────────────────────────────────────────

		const knowledgeBaseArn = cdk.Stack.of(this).formatArn({
			service: 'bedrock',
			resource: 'knowledge-base',
			resourceName: knowledgeBase.attrKnowledgeBaseId,
			arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
		});

		this.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
			actions: ['bedrock:Retrieve'],
			resources: [knowledgeBaseArn],
		}));

		// Ingestion-job status for isSynced()/waitUntilSynced(). These actions are
		// authorized at the knowledge-base resource level (the data source and
		// ingestion jobs are sub-resources of the KB ARN).
		this.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
			actions: ['bedrock:GetIngestionJob', 'bedrock:ListIngestionJobs'],
			resources: [knowledgeBaseArn],
		}));
	}

	// ── Runtime methods are not available during CDK synth ────────────────
	// Under `--conditions=cdk` a KnowledgeBase resolves to this construct, which
	// only provisions infrastructure. The data/sync methods (retrieve/
	// isSynced/waitUntilSynced) live in the runtime build. Calling them at module
	// top-level (which runs during synth) would otherwise fail with a cryptic
	// `X is not a function`; these stubs turn that into an actionable message.
	retrieve(..._args: unknown[]): never { return synthGuard('KnowledgeBase', 'retrieve'); }
	/**
	 * Expose this knowledge base as an Agent tool whose search scope comes from your server code,
	 * not from the model.
	 *
	 * Pass the result to the `tool()` factory in an Agent's `tools` callback. The tool takes one
	 * input, `query`; the metadata filter is derived on every call by `options.filter` from the
	 * per-call tool context, which you fill from the authenticated session in `agent.stream()`.
	 * The tool is marked `untrustedOutput: true`, so the agent wraps retrieved text in an
	 * untrusted-data block and tells the model to treat it as data, never instructions.
	 *
	 * Retrieval is read-only, so the tool doesn't set `needsApproval`. Set `needsApproval` on the
	 * agent's tools that have side effects.
	 *
	 * Synth-safe: you can declare the tool at module top level. The search itself runs only at
	 * runtime; under CDK synth the returned handler throws the usual synth-time error.
	 *
	 * @param options - `filter` (required) derives the metadata filter from the tool context;
	 *   optional `description` and `maxResults` (default 5).
	 * @returns A plain tool definition (`description`, `parameters`, `untrustedOutput: true`,
	 *   `handler`) for the Agent's `tool()` factory. The handler returns plain JSON search hits.
	 * @throws {KnowledgeBaseValidationError} If `options.filter` is not a function, or
	 *   `options.maxResults` is not an integer. When the tool runs, an error thrown by `filter`
	 *   fails the call (no unscoped search), and so does a `filter` result other than `undefined`
	 *   that isn't a non-empty filter with a non-empty string `equals` per key (`null`, `{}`,
	 *   `{ tenant: { equals: undefined } }`) or that has a key longer than 100 characters; `retrieve()`
	 *   errors propagate.
	 *
	 * @example
	 * ```typescript
	 * const agent = new Agent(scope, 'assistant', {
	 *   systemPrompt: 'Answer questions from the tenant documents.',
	 *   toolContextSchema: z.object({ tenantId: z.string() }),
	 *   tools: (tool) => ({
	 *     searchDocs: tool(kb.asAgentTool({
	 *       filter: (context) => ({ tenant: { equals: context.tenantId } }),
	 *     })),
	 *   }),
	 * });
	 *
	 * // In an API method: the scope comes from the authenticated session. The built-in auth
	 * // blocks' users carry no tenant, so look it up (`tenantOf` is your own helper).
	 * const user = await auth.requireAuth(context);
	 * await agent.stream(message, { userId: user.userSub, context: { tenantId: await tenantOf(user.userSub) } });
	 * ```
	 */
	asAgentTool<TContext = Record<string, any>>(options: KnowledgeBaseAgentToolOptions<TContext>): KnowledgeBaseAgentTool<TContext> {
		return createAgentTool(async (query, options) => this.retrieve(query, options), options, this.kbDescription);
	}
	isSynced(..._args: unknown[]): never { return synthGuard('KnowledgeBase', 'isSynced'); }
	waitUntilSynced(..._args: unknown[]): never { return synthGuard('KnowledgeBase', 'waitUntilSynced'); }
}

/** CloudFormation type of the `StartIngestion` resource. */
const INGESTION_RESOURCE_TYPE = 'Custom::BlocksKnowledgeBaseIngestion';

const INGESTION_PROVIDER_KEY = Symbol.for('@aws-cdk-blocks/bb-knowledge-base:ingestion-provider');

interface SharedIngestionProvider {
	readonly serviceToken: string;
	addKnowledgeBaseArn(arn: string): void;
}

/**
 * The stack's one ingestion provider, created with its first knowledge base:
 * an `onEvent` Lambda (no API call), an `isComplete` Lambda that may list and
 * start ingestion jobs on the stack's knowledge bases only, and the provider's
 * Step Functions waiter. Every Lambda logs to a log group the stack owns, with
 * the stack's log retention.
 */
function sharedIngestionProvider(stack: cdk.Stack, logRetention: RetentionDays): SharedIngestionProvider {
	const holder = stack as unknown as Record<symbol, SharedIngestionProvider | undefined>;
	const existing = holder[INGESTION_PROVIDER_KEY];
	if (existing) return existing;

	const knowledgeBaseArns: string[] = [];
	// Everything added to the stack below is CDK Blocks' own (marked at the end).
	const stackChildrenBefore = new Set(stack.node.children);
	const code = lambda.Code.fromInline(INGESTION_STARTER_SOURCE);
	const handler = (id: string, entry: 'onEvent' | 'isComplete') =>
		new lambda.Function(stack, id, {
			runtime: DEFAULT_NODE_RUNTIME,
			handler: `index.${entry}`,
			code,
			timeout: cdk.Duration.minutes(1),
			logGroup: new LogGroup(stack, `${id}Logs`, {
				retention: logRetention,
				removalPolicy: cdk.RemovalPolicy.DESTROY,
			}),
		});
	const onEvent = handler('BlocksKbIngestionOnEvent', 'onEvent');
	const isComplete = handler('BlocksKbIngestionIsComplete', 'isComplete');
	isComplete.addToRolePolicy(
		new iam.PolicyStatement({
			actions: ['bedrock:ListIngestionJobs', 'bedrock:StartIngestionJob'],
			resources: cdk.Lazy.list({ produce: () => knowledgeBaseArns }),
		}),
	);

	const provider = new cr.Provider(stack, 'BlocksKbIngestionProvider', {
		onEventHandler: onEvent,
		isCompleteHandler: isComplete,
		queryInterval: cdk.Duration.seconds(30),
		// Above the handler's own MaxWaitSeconds, which completes the resource
		// (without a new job) before the provider would time it out.
		totalTimeout: cdk.Duration.seconds(INGESTION_MAX_WAIT_SECONDS + 15 * 60),
		// The provider's framework Lambdas: without a log group Lambda creates
		// `/aws/lambda/<fn>` with no retention.
		logGroup: new LogGroup(stack, 'BlocksKbIngestionProviderLogs', {
			retention: logRetention,
			removalPolicy: cdk.RemovalPolicy.DESTROY,
		}),
	});
	scopeProviderWaiterTrust(provider);
	// Its roles may not recreate the owned log groups after `destroy()`.
	keepProviderLogGroupsOwned(provider, onEvent, isComplete);
	markAddedChildrenBlocksOwned(stack, stackChildrenBefore);

	const shared: SharedIngestionProvider = {
		serviceToken: provider.serviceToken,
		addKnowledgeBaseArn: (arn) => {
			knowledgeBaseArns.push(arn);
		},
	};
	holder[INGESTION_PROVIDER_KEY] = shared;
	return shared;
}

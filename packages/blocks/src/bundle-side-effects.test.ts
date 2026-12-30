// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type BuildOptions, buildSync, type Metafile } from 'esbuild';
import ts from 'typescript';

/**
 * Repo invariant: every Building Block package declares `sideEffects`, and the
 * declaration is true.
 *
 * `aws-cdk-blocks` re-exports every block. A bundler drops the ones an app does
 * not use only if their `package.json` says that importing them does nothing:
 *
 * - **Missing declaration**: every app's Lambda carries every block, its SDK
 *   clients, and `aws-xray-sdk-core`, which turns on an async hook at import.
 * - **Wrong declaration**: a module that works by being imported (a client
 *   middleware, the guard of a mock entry) disappears from the bundle without
 *   an error. Such a module must be listed in `sideEffects`.
 *
 * Run: node --test dist/bundle-side-effects.test.js
 */

const blocksDir = join(fileURLToPath(import.meta.url), '..', '..');
const repoRoot = join(blocksDir, '..', '..');
const nodeModules = join(repoRoot, 'node_modules');
// Inside the package, so a bundle resolves the external `@aws-sdk/*` packages, but not in a published folder:
// an interrupted run leaves it behind.
const outDir = mkdtempSync(join(blocksDir, '.bundle-side-effects.'));
after(() => rmSync(outDir, { recursive: true, force: true }));

interface Manifest {
	dependencies?: Record<string, string>;
	sideEffects?: string[];
}

const readManifest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
const umbrella = readManifest(blocksDir);
const isBlock = (name: string): boolean => name.startsWith('@aws-cdk-blocks/bb-');
const shortName = (name: string): string => name.replace('@aws-cdk-blocks/', '');
const allBlocks = Object.keys(umbrella.dependencies ?? {}).filter(isBlock);

/** `name` and the block packages it depends on, transitively. */
function withDependencies(name: string, seen = new Set<string>()): Set<string> {
	if (seen.has(name)) return seen;
	seen.add(name);
	const { dependencies } = readManifest(realpathSync(join(nodeModules, name)));
	for (const dep of Object.keys(dependencies ?? {}).filter(isBlock)) withDependencies(dep, seen);
	return seen;
}

let bundleCount = 0;

/** Bundle `contents` (resolved as a file of this package) and return the output file. */
function bundle(contents: string, options: BuildOptions): string {
	const outfile = join(outDir, `bundle-${bundleCount++}.cjs`);
	buildSync({
		...options,
		stdin: { contents, resolveDir: blocksDir },
		bundle: true,
		format: 'cjs',
		outfile,
		logLevel: 'silent',
	});
	return outfile;
}

/** The esbuild arguments, without entry and output file, that CDK runs for the default compute of a `BlocksStack`. */
function lambdaBundlingArgs(): string[] {
	const handler = join(outDir, 'handler.mjs');
	const backend = join(outDir, 'backend.mjs');
	writeFileSync(handler, 'export const handler = async () => {};');
	writeFileSync(backend, 'export {};');
	const commands = run<string[][]>(
		`
		const childProcess = require('node:child_process');
		const { spawnSync } = childProcess;
		const commands = [];
		childProcess.spawnSync = (command, args, options) => {
			commands.push(args ?? []);
			return spawnSync(command, args, options);
		};
		(async () => {
			const { App } = require('aws-cdk-lib');
			const { BlocksPresets, BlocksStack } = await import('aws-cdk-blocks/cdk');
			await BlocksStack.create(new App({ outdir: 'cdk.out' }), 'Stack', {
				backendHandlerPath: ${JSON.stringify(handler)},
				backendCDKPath: ${JSON.stringify(backend)},
				defaults: BlocksPresets.production,
			});
			console.log('\\n' + JSON.stringify(commands));
		})();`,
		{ NODE_OPTIONS: '--conditions=cdk' },
	);
	const command = commands.find((args) => args.includes('--bundle') && args.includes(handler));
	assert.ok(command, `CDK ran no esbuild command for the handler: ${JSON.stringify(commands)}`);
	return command.slice(command.indexOf('--bundle')).filter((arg) => arg !== handler && !arg.startsWith('--outfile='));
}

let lambdaArgs: string[] | undefined;

/** Bundle `contents` as CDK bundles the handler file of an app, and return the output file and the modules in it. */
function bundleHandler(contents: string, extraArgs: string[] = []): { outfile: string; modules: string[] } {
	lambdaArgs ??= lambdaBundlingArgs();
	const name = `lambda-${bundleCount++}`;
	const entry = join(outDir, `${name}-entry.mjs`);
	const outfile = join(outDir, `${name}.${lambdaArgs.includes('--format=esm') ? 'mjs' : 'cjs'}`);
	const metafile = join(outDir, `${name}.meta.json`);
	writeFileSync(entry, contents);
	// The metafile names each module relative to the working directory.
	execFileSync(
		join(nodeModules, '.bin', 'esbuild'),
		[...lambdaArgs, entry, `--outfile=${outfile}`, `--metafile=${metafile}`, ...extraArgs],
		{ cwd: repoRoot, stdio: 'pipe' },
	);
	const { outputs }: Metafile = JSON.parse(readFileSync(metafile, 'utf-8'));
	return { outfile, modules: Object.keys(outputs[relative(repoRoot, outfile)].inputs) };
}

/** Bundle an app's Lambda: `backend` is the source of its `cdk-blocks/index.ts`. */
function bundleLambda(backend: string, extraArgs: string[] = []): ReturnType<typeof bundleHandler> {
	const backendFile = join(outDir, `backend-${bundleCount}.mjs`);
	writeFileSync(backendFile, backend);
	return bundleHandler(
		`import { createLambdaHandler } from 'aws-cdk-blocks/lambda-handler';
		export const handler = createLambdaHandler(() => import(${JSON.stringify(backendFile)}));`,
		extraArgs,
	);
}

/** Run `script` in a fresh Node process and parse the last line it prints. */
function run<T>(script: string, env: Record<string, string> = {}): T {
	const out = execFileSync(process.execPath, ['--input-type=commonjs', '-e', script], {
		cwd: outDir,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { PATH: process.env.PATH, CDK_DISABLE_CLI_TELEMETRY: '1', AWS_REGION: 'us-east-1', ...env },
	});
	return JSON.parse(out.trim().split('\n').pop() ?? 'null') as T;
}

const blocksIn = (modules: string[]): string[] =>
	[...new Set(modules.flatMap((m) => /^packages\/(bb-[^/]+)\//.exec(m)?.[1] ?? []))].sort();

/** Script that loads the Lambda bundle `outfile`, runs `before`, calls `method` over RPC and prints `report` as JSON. */
const invokeScript = (outfile: string, method: string, report: string, before = ''): string => `
	globalThis.__BLOCKS_CLIENT_MIDDLEWARE__ = [];
	const { handler } = require(${JSON.stringify(outfile)});
	const context = { awsRequestId: 'r', getRemainingTimeInMillis: () => 30000 };
	(async () => {
		${before}
		const res = await handler({ httpMethod: 'POST', path: '/cdk-blocks/api', requestContext: { stage: 'prod' },
			headers: { Host: 'api.example.com', 'content-type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: '${method}', params: [] }) }, context);
		const rpc = JSON.parse(res.body);
		console.log('\\n' + JSON.stringify(${report}));
		process.exit(0);
	})().catch((e) => { console.error(e); process.exit(1); });`;

describe('Lambda bundle: unused blocks', () => {
	const apps = [
		{
			name: 'an app without a block',
			uses: [],
			source: `
				import { ApiNamespace, Scope } from 'aws-cdk-blocks';
				export const api = new ApiNamespace(new Scope('app'), 'api', () => ({ async ping() { return 'pong'; } }));`,
		},
		{
			name: 'an app with one KVStore',
			uses: ['@aws-cdk-blocks/bb-kv-store'],
			source: `
				import { ApiNamespace, KVStore, Scope } from 'aws-cdk-blocks';
				const scope = new Scope('app');
				const store = new KVStore(scope, 'store');
				export const api = new ApiNamespace(scope, 'api', () => ({
					async ping() { return store ? 'pong' : null; },
				}));`,
		},
	];
	for (const { name, uses, source } of apps) {
		test(`${name} serves an RPC from a bundle with only the blocks it uses, and not the X-Ray SDK`, () => {
			assert.ok(allBlocks.length >= 19, `expected every block of aws-cdk-blocks, found ${allBlocks.length}`);
			// aws-cdk-blocks itself reads the version of bb-lambda-compute, the default compute.
			const used = new Set([
				'@aws-cdk-blocks/bb-lambda-compute',
				...uses.flatMap((u) => [...withDependencies(u)]),
			]);
			const { outfile, modules } = bundleLambda(source);
			assert.deepStrictEqual(
				blocksIn(modules),
				[...used].map(shortName).sort(),
				'a block the app does not use is in its Lambda bundle: declare `sideEffects` in the package.json of that block',
			);
			assert.deepStrictEqual(
				modules.filter((m) => /node_modules\/(aws-xray-sdk-core|cls-hooked)\//.test(m)),
				[],
			);
			// aws-cdk-blocks itself must not declare `sideEffects`: esbuild then skips the initialization behind
			// `aws-cdk-blocks/lambda-handler`, and every request fails (HTTP 502).
			assert.strictEqual(run<{ result: string }>(invokeScript(outfile, 'api.ping', 'rpc')).result, 'pong');
		});
	}
});

/** What the blocks of an app registered while its Lambda bundle loaded, and what an RPC then answered. */
interface Registered {
	eventHandlers: string[];
	clientMiddleware: string[];
	routes: string[];
	xrayNamespaces: string[];
	rpc: unknown;
}

describe('Lambda bundle: used blocks', () => {
	const source = `
		import {
			Agent, ApiNamespace, AppSetting, AsyncJob, Auth, Compute, CronJob, Dashboard, Database, EmailClient, FileBucket,
			KnowledgeBase, KVStore, Logger, Metrics, RawRoute, Realtime, Scope, Secret, Tracer,
		} from 'aws-cdk-blocks';
		const scope = new Scope('app');
		const ran = {};
		const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
		new KVStore(scope, 'store');
		new AppSetting(scope, 'setting', {});
		new Secret(scope, 'secret');
		new Logger(scope, 'logger');
		new Metrics(scope, 'metrics');
		new Compute(scope, 'compute', { type: 'serverless' });
		new Database(scope, 'db');
		new EmailClient(scope, 'mail', { fromAddress: 'app@example.com' });
		new KnowledgeBase(scope, 'kb', { source: './knowledge' });
		new Dashboard(scope, 'dashboard');
		new FileBucket(scope, 'files');
		new Realtime(scope, 'live', { namespaces: { chat: Realtime.namespace(schema) } });
		new AsyncJob(scope, 'job', { handler: async (payload) => { ran.job = payload; } });
		new CronJob(scope, 'cron', { schedule: 'rate(1 hour)', handler: async (event) => { ran.cron = event.jobName; } });
		new RawRoute(scope, 'hook', { path: '/hook', method: 'GET', handler: async () => {} });
		new Agent(scope, 'agent', { systemPrompt: 'x' });
		const auth = new Auth(scope, 'auth', {
			store: 'builtin',
			providers: { corp: { type: 'oidc', issuer: 'https://idp.example.com', clientId: 'c' } },
		});
		export const authApi = auth.createApi();
		const tracer = new Tracer(scope, 'tracer');
		export const api = new ApiNamespace(scope, 'api', () => ({
			async traced() { return await tracer.startSegment('work', async () => ran); },
		}));`;

	/** Load the bundle, send it one SQS record, one schedule event and one RPC, and report what is registered. */
	const probe = (outfile: string): Registered =>
		run<Registered>(
			invokeScript(
				outfile,
				'api.traced',
				`{
					eventHandlers: [...globalThis.__BLOCKS_LAMBDA_EVENT_HANDLERS__.keys()].sort(),
					clientMiddleware: [...globalThis.__BLOCKS_CLIENT_MIDDLEWARE__].sort(),
					routes: globalThis.__AWS_BLOCKS_RAW_ROUTE_REGISTRY_V1__.routes.map((r) => r.method + ' ' + r.path).sort(),
					xrayNamespaces: Object.keys(process.namespaces ?? {}),
					rpc: rpc.result ?? rpc,
				}`,
				`
				await handler({ Records: [{ eventSource: 'aws:sqs', eventSourceARN: 'arn:aws:sqs:us-east-1:123456789012:jobs',
					messageId: 'm', receiptHandle: 'h', body: JSON.stringify({ n: 1 }),
					attributes: { ApproximateReceiveCount: '1', SentTimestamp: '1767225600000' } }] }, context);
				await handler({ source: 'blocks.cronjob', jobName: 'stack-app-cron', scheduledTime: '2026-01-01T00:00:00Z' }, context);`,
			),
			{
				BLOCKS_STACK_NAME: 'stack',
				BLOCKS_QUEUE_URL_STACK_APP_JOB: 'https://sqs.us-east-1.amazonaws.com/123456789012/jobs',
			},
		);

	test('every block registers its event handlers, client middleware, routes and X-Ray hook', () => {
		const registered = probe(bundleLambda(source).outfile);
		assert.deepStrictEqual(registered.eventHandlers, [
			'aws:sqs:jobs',
			'blocks.cronjob:stack-app-cron',
			'blocks.websocket:stack-app-agent-rt',
			'blocks.websocket:stack-app-live',
		]);
		assert.deepStrictEqual(
			[...new Set(registered.clientMiddleware)],
			['@aws-cdk-blocks/bb-file-bucket/middleware', '@aws-cdk-blocks/bb-realtime/aws-middleware'],
		);
		for (const route of ['GET /hook', 'GET /cdk-blocks/dashboard', 'GET /cdk-blocks/auth/callback']) {
			assert.ok(registered.routes.includes(route), `${route} is not registered: ${registered.routes.join(', ')}`);
		}
		assert.deepStrictEqual(registered.xrayNamespaces, ['AWSXRay']);
		assert.deepStrictEqual(registered.rpc, { job: { n: 1 }, cron: 'stack-app-cron' });
		// --ignore-annotations makes esbuild keep every imported module, whatever `sideEffects` says.
		assert.deepStrictEqual(registered, probe(bundleLambda(source, ['--ignore-annotations']).outfile));
	});
});

describe('browser bundle: client middleware', () => {
	// The generated `cdk-blocks/client.js` imports the middleware for its effect only.
	const cases = [
		{
			specifiers: ['@aws-cdk-blocks/bb-file-bucket/middleware', '@aws-cdk-blocks/bb-file-bucket/mock-middleware'],
			descriptor: { __blocks: 'file-bucket/download', url: 'https://files.example.com/a' },
			method: 'download',
		},
		{
			specifiers: ['@aws-cdk-blocks/bb-realtime/aws-middleware', '@aws-cdk-blocks/bb-realtime/mock-middleware'],
			descriptor: {
				__blocks: 'realtime/channel',
				channel: 'c',
				wsUrl: 'wss://ws.example.com',
				connectToken: 't',
				token: 't',
			},
			method: 'subscribe',
		},
	];
	for (const { specifiers, descriptor, method } of cases) {
		for (const specifier of specifiers) {
			test(`${shortName(specifier)} still hydrates a response`, () => {
				const outfile = bundle(
					`import { ApiNamespaceClient } from 'aws-cdk-blocks/client';
					import '${specifier}';
					export const api = ApiNamespaceClient('api', { url: 'https://api.example.com' });`,
					{ platform: 'browser', conditions: ['browser'], minify: true },
				);
				const hydrated = run<string>(`
					globalThis.fetch = async () => Response.json({ jsonrpc: '2.0', id: 1, result: ${JSON.stringify(descriptor)} });
					require(${JSON.stringify(outfile)}).api.get().then((r) => console.log(JSON.stringify(typeof r.${method})));`);
				assert.strictEqual(hydrated, 'function');
			});
		}
	}
});

describe('bundle without the aws-runtime condition', () => {
	// A bare import keeps a module only if `sideEffects` lists it. An app gets the same result from any import
	// that uses nothing the entry defines itself: every value of Logger, or `KVStoreErrors`.
	test('the mock entry of every block still refuses to load on deployed compute', () => {
		assert.ok(allBlocks.length >= 19, `expected every block of aws-cdk-blocks, found ${allBlocks.length}`);
		const files = allBlocks.map((name) => ({
			name: shortName(name),
			outfile: bundle(`import '${name}';`, {
				platform: 'node',
				external: ['@aws-sdk/*'],
				define: { 'import.meta.url': '"file:///bundle.js"' },
			}),
		}));
		const loaded = run<string[]>(
			`
			const loaded = [];
			for (const { name, outfile } of ${JSON.stringify(files)}) {
				try { require(outfile); loaded.push(name); }
				catch (e) { if (!/mock entry/.test(e.message)) loaded.push(name + ': ' + e.message); }
			}
			console.log(JSON.stringify(loaded));`,
			{ BLOCKS_CONFIG_BUCKET: 'bucket', BLOCKS_CONFIG_KEY: 'key' },
		);
		assert.deepStrictEqual(loaded, []);
	});
});

describe('Lambda bundle: a block value used by the handler file', () => {
	// The handler file loads the backend with `import()`, so esbuild initializes the modules they share on first use.
	for (const from of ['@aws-cdk-blocks/bb-database', 'aws-cdk-blocks']) {
		test(`the values bb-database re-exports are initialized when imported from ${from}`, () => {
			const backendFile = join(outDir, 'kysely-backend.mjs');
			writeFileSync(backendFile, "export { DatabaseDialect } from '@aws-cdk-blocks/bb-database/kysely';");
			const { outfile } = bundleHandler(
				`import { DatabaseErrors, sql } from '${from}';
				const { UniqueConstraintViolation } = DatabaseErrors;
				export const used = [sql\`SELECT \${1}\`, UniqueConstraintViolation];
				export const backend = () => import(${JSON.stringify(backendFile)});`,
			);
			const used = run<unknown[]>(`
				const { used, backend } = require(${JSON.stringify(outfile)});
				backend().then(() => { console.log(JSON.stringify(used)); process.exit(0); });`);
			assert.deepStrictEqual(used, [{ sql: 'SELECT $1', params: [1] }, 'UniqueConstraintViolationException']);
		});
	}
});

/**
 * Callees that only create a value: they change nothing outside it and run no callback while the module loads.
 * A global goes by its name, an import by `<specifier>#<export>`, and `()` stands for the result of a call.
 */
const PURE_CALLS = new Set([
	'Object.entries',
	'Object.fromEntries',
	'Object.keys',
	'Object.values',
	'String.raw',
	'Symbol',
	'Symbol.for',
	'new Map',
	'new RegExp',
	'new Set',
	'new TextEncoder',
	'new WeakMap',
	'new WeakSet',
	'new events#EventEmitter',
	'new node:async_hooks#AsyncLocalStorage',
	'node:crypto#randomBytes',
	'node:crypto#randomBytes().toString',
	'node:module#createRequire',
	'node:path#dirname',
	'node:path#join',
	'node:url#fileURLToPath',
	'new @aws-sdk/client-cloudformation#CloudFormationClient',
	'new @aws-sdk/client-cognito-identity-provider#CognitoIdentityProviderClient',
	'new @aws-sdk/client-dynamodb#DynamoDBClient',
	'new @aws-sdk/client-ssm#SSMClient',
	'aws-cdk-lib#Duration.seconds',
	'defu#createDefu',
	'ulid#monotonicFactory',
	'zod#z.any',
	'zod#z.any().optional',
	'zod#z.array',
	'zod#z.array().optional',
	'zod#z.enum',
	'zod#z.number',
	'zod#z.object',
	'zod#z.object().optional',
	'zod#z.string',
	'zod#z.string().default',
	'zod#z.string().optional',
	'zod#z.unknown',
	'zod#z.unknown().optional',
]);

/** Built files that act when imported and are not in `sideEffects`: what they run, and why no other file needs it. */
const NOT_LISTED: Record<string, { runs: string[]; why: string }> = {
	'bb-auth/dist/cdk/immutability-guard-lambda.js': {
		runs: ['#createGuardHandler'],
		why: 'creates its own exported handler',
	},
	'bb-auth/dist/idp-registration-lambda.js': { runs: ['#createHandler'], why: 'creates its own exported handler' },
	'bb-auth/dist/index.aws.js': {
		runs: ['./auth-base.js#defineAuthLayer'],
		why: 'registers the layer of its own `Auth` class, which only a user of `Auth` needs',
	},
	'bb-auth/dist/migrate/rules.js': {
		runs: [
			'#same',
			'[].map',
			'[].flatMap',
			'Object.entries().filter',
			'Object.entries().filter().map',
			'#AUTH_COMMON_NAMES.has',
		],
		why: 'computes its own tables',
	},
	'bb-auth/dist/migrate/transform.js': { runs: ['Object.values().flatMap'], why: 'computes its own table' },
	'bb-database/dist/engines/pg-engine.js': { runs: ['../errors.js#translated'], why: 'creates its own function' },
	'bb-database/dist/engines/pglite-cluster.js': {
		runs: ['../constants.js#quoteIdent', '../errors.js#translated'],
		why: 'creates its own SQL string and function',
	},
	'bb-realtime/dist/ws-server.js': {
		runs: ['#localRealtimeBus.setMaxListeners'],
		why: 'configures its own exported event bus',
	},
	'bb-secret/dist/index.aws.js': {
		runs: ['Object.assign'],
		why: 'adds `fromExisting` to its own `Secret` class',
	},
};

/** Bundles that are the entry of their own Lambda; no module imports them. */
const LAMBDA_ENTRIES = new Set([
	'bb-auth/dist/idp-registration-lambda/index.js',
	'bb-auth/dist/immutability-guard-lambda/index.js',
	'bb-kv-store/dist/gsi-manager-lambda/index.js',
]);

/** The names that `source` binds at top level: an import as `<specifier>#<export>`, a declaration as `#<name>`. */
function bindingsOf(source: ts.SourceFile): Map<string, string> {
	const bindings = new Map<string, string>();
	const declare = (node: ts.Node): void => {
		if (ts.isIdentifier(node)) bindings.set(node.text, `#${node.text}`);
		else ts.forEachChild(node, declare);
	};
	for (const statement of source.statements) {
		if (ts.isVariableStatement(statement)) {
			for (const { name } of statement.declarationList.declarations) declare(name);
		} else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
			if (statement.name) declare(statement.name);
		} else if (ts.isImportDeclaration(statement) && statement.importClause) {
			const from = (statement.moduleSpecifier as ts.StringLiteral).text;
			const { name, namedBindings } = statement.importClause;
			if (name) bindings.set(name.text, `${from}#default`);
			if (namedBindings && ts.isNamespaceImport(namedBindings))
				bindings.set(namedBindings.name.text, `${from}#*`);
			else if (namedBindings) {
				for (const e of namedBindings.elements)
					bindings.set(e.name.text, `${from}#${(e.propertyName ?? e.name).text}`);
			}
		}
	}
	return bindings;
}

const isAssignment = (kind: ts.SyntaxKind): boolean =>
	kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

/** Everything `source` runs when it is imported that is not in PURE_CALLS, with its line. */
function effectsOf(source: ts.SourceFile): { what: string; line: number }[] {
	const bindings = bindingsOf(source);
	const effects: { what: string; line: number }[] = [];
	const textOf = (node: ts.Node): string => node.getText(source).replace(/\s+/g, ' ').slice(0, 60);
	const report = (node: ts.Node, what = textOf(node)): void => {
		effects.push({ what, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
	};
	const nameOf = (node: ts.Expression): string => {
		if (ts.isIdentifier(node)) return bindings.get(node.text) ?? node.text;
		if (ts.isPropertyAccessExpression(node))
			return `${nameOf(node.expression)}.${node.name.text}`.replace('#*.', '#');
		if (ts.isCallExpression(node)) return `${nameOf(node.expression)}()`;
		if (ts.isArrayLiteralExpression(node)) return '[]';
		return textOf(node);
	};
	const call = (node: ts.Node, name: string, args: readonly ts.Expression[] = []): void => {
		if (PURE_CALLS.has(name)) return;
		report(node, name);
		// An impure callee may run the functions it is given.
		for (const arg of args) if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) visit(arg.body);
	};
	const visit = (node: ts.Node): void => {
		if (ts.isFunctionLike(node)) {
			if (node.name) visit(node.name);
			return;
		}
		if (
			ts.isPropertyDeclaration(node) &&
			!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
		) {
			visit(node.name);
			return;
		}
		if (ts.isImportDeclaration(node)) {
			if (!node.importClause) report(node);
			return;
		}
		if (ts.isCallExpression(node)) call(node, nameOf(node.expression), node.arguments);
		else if (ts.isNewExpression(node)) call(node, `new ${nameOf(node.expression)}`, node.arguments);
		else if (ts.isTaggedTemplateExpression(node)) call(node, nameOf(node.tag));
		else if (
			ts.isAwaitExpression(node) ||
			ts.isDeleteExpression(node) ||
			ts.isThrowStatement(node) ||
			ts.isPostfixUnaryExpression(node) ||
			(ts.isPrefixUnaryExpression(node) &&
				(node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) ||
			(ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind))
		) {
			report(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return effects;
}

describe('sideEffects lists', () => {
	const files = allBlocks.flatMap((name) => {
		const dir = realpathSync(join(nodeModules, name));
		const listed = new Set(
			(readManifest(dir).sideEffects ?? assert.fail(`${name} declares no sideEffects`)).map((f) => join(dir, f)),
		);
		return readdirSync(join(dir, 'dist'), { recursive: true, encoding: 'utf-8' })
			.filter((f) => f.endsWith('.js') && !/test\.js$|^(test-support|e2e|__fixtures__)\//.test(f))
			.map((f) => join(dir, 'dist', f))
			.map((path) => ({ path, name: relative(join(repoRoot, 'packages'), path), listed: listed.has(path) }));
	});
	const unlisted = files
		.filter((f) => !f.listed)
		.map(({ path, name }) => ({
			name,
			source: ts.createSourceFile(path, readFileSync(path, 'utf-8'), ts.ScriptTarget.Latest, true),
		}));

	test('every built file that acts when imported is listed', () => {
		assert.ok(files.length >= 300, `expected the built files of every block, found ${files.length}`);
		const unexplained: string[] = [];
		const stale = new Set(LAMBDA_ENTRIES);
		for (const [name, { runs }] of Object.entries(NOT_LISTED))
			for (const what of runs) stale.add(`${name} ${what}`);
		for (const { name, source } of unlisted) {
			if (LAMBDA_ENTRIES.has(name)) {
				stale.delete(name);
				continue;
			}
			for (const { what, line } of effectsOf(source)) {
				if (NOT_LISTED[name]?.runs.includes(what)) stale.delete(`${name} ${what}`);
				else unexplained.push(`${name}:${line} ${what}`);
			}
		}
		assert.deepStrictEqual(
			unexplained,
			[],
			`These run when their file is imported, but a bundler drops the import of an unlisted file without an error:
  ${unexplained.join('\n  ')}
If anything outside the file can see the effect, add the file to \`sideEffects\` in the package.json of its block.
If the call only creates a value, add it to PURE_CALLS in bundle-side-effects.test.ts.
If only this file sees the effect, add it to NOT_LISTED there, with the reason.`,
		);
		assert.deepStrictEqual([...stale], [], 'these exceptions match nothing: remove them');
	});

	test('no unlisted file uses `export *`', () => {
		// esbuild can skip initializing the module behind it (see the bb-database test above).
		const stars = unlisted.filter(({ source }) =>
			source.statements.some((s) => ts.isExportDeclaration(s) && !s.exportClause),
		);
		assert.deepStrictEqual(
			stars.map((f) => f.name),
			[],
		);
	});
});

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	DEFAULT_TYPEGEN_MODULES,
	generateHostingValuesDts,
	renderHostingValuesDts,
	runTypegenCli,
	scanValueKeys,
	watchHostingValues,
} from './secret-typegen.js';

/** Poll `probe` until it returns a truthy value or the timeout elapses. */
async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs = 3000): Promise<T | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = await probe();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 25));
	}
	return null;
}

/**
 * Rewrite `file` until `probe` returns a truthy value: a recursive `fs.watch` on macOS can miss
 * a write that lands right after it starts.
 */
async function rewriteUntil<T>(file: string, content: string, probe: () => Promise<T | null>): Promise<T | null> {
	let writtenAt = 0;
	return waitFor(async () => {
		if (Date.now() - writtenAt >= 300) {
			await writeFile(file, content, 'utf-8');
			writtenAt = Date.now();
		}
		return probe();
	});
}

const tmpDirs: string[] = [];

async function fixture(files: Record<string, string>): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'blocks-typegen-'));
	tmpDirs.push(dir);
	const { mkdir } = await import('node:fs/promises');
	const { dirname } = await import('node:path');
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(dir, rel);
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, content, 'utf-8');
	}
	return dir;
}

after(async () => {
	const { rm } = await import('node:fs/promises');
	await Promise.all(tmpDirs.map((d) => rm(d, { recursive: true, force: true }).catch(() => {})));
});

void describe('scanValueKeys()', () => {
	void it('collects string-literal secret()/config() keys, sorted + de-duped', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `
				import { secret, config } from '@aws-cdk-blocks/hosting';
				const e = {
					STRIPE_KEY: secret('STRIPE_KEY'),
					FEATURE_FLAGS: config('FEATURE_FLAGS'),
					DB: secret('DB_PASSWORD'),
				};
				const dupe = secret('STRIPE_KEY'); // duplicate → collapsed
			`,
		});
		const scan = await scanValueKeys({ cwd });
		assert.deepEqual(scan.secretKeys, ['DB_PASSWORD', 'STRIPE_KEY']);
		assert.deepEqual(scan.configKeys, ['FEATURE_FLAGS']);
		assert.equal(scan.dynamicCallSites.length, 0);
	});

	void it('ignores commented-out and string-literal occurrences (AST, not regex)', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `
				import { secret } from '@aws-cdk-blocks/hosting';
				// secret('COMMENTED') should NOT be captured
				const s = "secret('IN_A_STRING')"; // not a call
				const real = secret('REAL_KEY');
			`,
		});
		const scan = await scanValueKeys({ cwd });
		assert.deepEqual(scan.secretKeys, ['REAL_KEY']);
	});

	void it('reports non-literal keys as dynamic call sites (skipped)', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `
				import { secret } from '@aws-cdk-blocks/hosting';
				const NAME = 'X';
				const dyn = secret(NAME);
				const lit = secret('LITERAL');
			`,
		});
		const scan = await scanValueKeys({ cwd });
		assert.deepEqual(scan.secretKeys, ['LITERAL']);
		assert.equal(scan.dynamicCallSites.length, 1);
		assert.equal(scan.dynamicCallSites[0].fn, 'secret');
		assert.ok(scan.dynamicCallSites[0].line > 0);
	});

	void it('resolves the import binding, not the identifier text', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `
				import { secret as sec, config } from '@aws-cdk-blocks/hosting';
				// A local function of the same name must NOT be treated as a marker.
				function secretHelper() { return 'x'; }
				const localSecret = (k: string) => k;

				const a = sec('ALIASED_KEY');        // aliased import → detected as secret
				const b = config('REAL_CONFIG');     // named import → detected as config
				const c = localSecret('LOCAL');      // local fn → ignored
			`,
			// A same-named import from an UNRELATED module (dotenv) must be ignored.
			'cdk-blocks/env.ts': `
				import { config } from 'dotenv';
				config({ path: '.env' });            // not a marker; also not a "non-literal" warning
			`,
		});
		const scan = await scanValueKeys({ cwd });
		assert.deepEqual(scan.secretKeys, ['ALIASED_KEY']);
		assert.deepEqual(scan.configKeys, ['REAL_CONFIG']);
		assert.equal(scan.dynamicCallSites.length, 0, 'dotenv config({path}) must not be flagged');
	});

	void it('detects markers imported via aws-cdk-blocks/cdk (the primary app path)', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `
				import { secret, config } from 'aws-cdk-blocks/cdk';
				const s = secret('VIA_BLOCKS_CDK');
				const c = config('CFG_VIA_BLOCKS_CDK');
			`,
		});
		const scan = await scanValueKeys({ cwd });
		assert.deepEqual(scan.secretKeys, ['VIA_BLOCKS_CDK']);
		assert.deepEqual(scan.configKeys, ['CFG_VIA_BLOCKS_CDK']);
	});

	void it('detects namespace-imported markers (import * as blocks)', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `
				import * as blocks from '@aws-cdk-blocks/core/cdk';
				const s = blocks.secret('NS_SECRET');
				const c = blocks.config('NS_CONFIG');
			`,
		});
		const scan = await scanValueKeys({ cwd });
		assert.deepEqual(scan.secretKeys, ['NS_SECRET']);
		assert.deepEqual(scan.configKeys, ['NS_CONFIG']);
	});

	void it('ignores marker-looking calls with no import binding in the file', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `secret('NO_IMPORT'); config('NO_IMPORT_2');`,
		});
		const scan = await scanValueKeys({ cwd });
		assert.deepEqual(scan.secretKeys, []);
		assert.deepEqual(scan.configKeys, []);
	});

	for (const [form, source] of Object.entries({
		'a unicode escape in the imported name': `import { s\\u0065cret as s } from '@aws-cdk-blocks/hosting'; s('K');`,
		'a code point escape in the imported name': `import { \\u{73}ecret as s } from '@aws-cdk-blocks/hosting'; s('K');`,
		'a unicode escape in a namespace member': `import * as b from '@aws-cdk-blocks/hosting'; b.s\\u0065cret('K');`,
		'an escape in a string import name': `import { "\\x73ecret" as s } from '@aws-cdk-blocks/hosting'; s('K');`,
		'a line continuation in the module name': `import { secret } from '@aws-cdk-\\\nblocks/hosting'; secret('K');`,
		'a plain aliased import': `import { secret as s } from 'aws-cdk-blocks'; s('K');`,
		'a plain string import name': `import { "secret" as s } from '@aws-cdk-blocks/hosting'; s('K');`,
		'an unclosed module name, as in a save while editing': `import { secret } from 'aws-cdk-blocks\nsecret('K');`,
	})) {
		void it(`detects a key declared with ${form}`, async () => {
			const cwd = await fixture({ 'cdk-blocks/index.cdk.ts': source });
			assert.deepEqual((await scanValueKeys({ cwd })).secretKeys, ['K']);
		});
	}

	void it('looks for the markerModules it is given, not only the defaults', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret } from '@acme/platform'; secret('K');`,
		});
		assert.deepEqual((await scanValueKeys({ cwd, markerModules: ['@acme/platform'] })).secretKeys, ['K']);
	});

	void it('lists every scanned file, whether or not it can declare a key', async () => {
		const plain = { 'cdk-blocks/index.ts': `export const a = 1;`, 'src/app.ts': `export const b = 2;` };
		const cwd = await fixture(plain);
		assert.deepEqual(await scanValueKeys({ cwd }), {
			secretKeys: [],
			configKeys: [],
			valueTypes: { secret: {}, config: {} },
			dynamicCallSites: [],
			scannedFiles: [join(cwd, 'cdk-blocks/index.ts'), join(cwd, 'src/app.ts')],
		});

		const declaring = await fixture({
			...plain,
			'cdk-blocks/index.cdk.ts': `import { secret } from '@aws-cdk-blocks/hosting'; secret('K');`,
		});
		assert.deepEqual((await scanValueKeys({ cwd: declaring })).scannedFiles, [
			join(declaring, 'cdk-blocks/index.cdk.ts'),
			join(declaring, 'cdk-blocks/index.ts'),
			join(declaring, 'src/app.ts'),
		]);
	});

	void it('infers schema types with the tsconfig that compiles each file, strict by default', async () => {
		// A solution-style root (create-vite, the Vite templates) has no compilerOptions of its own.
		// Read as the app's options, it turned strictNullChecks off and .nullable() lost its null.
		const schemas = `
import { z } from 'zod';
export const limits = config('LIMITS', { schema: z.object({ max: z.number().nullable(), label: z.string().optional() }) });
export const tags = config('TAGS', { schema: z.array(z.string().nullable()) });
export const keys = secret('KEYS', { schema: z.record(z.string(), z.string().optional()) });
`;
		const strictProject = { strict: true, module: 'ES2022', moduleResolution: 'bundler', skipLibCheck: true };
		const cwd = await fixture({
			'tsconfig.json': JSON.stringify({
				files: [],
				references: [{ path: './tsconfig.app.json' }, { path: './cdk-blocks' }],
			}),
			'tsconfig.app.json': JSON.stringify({
				compilerOptions: { ...strictProject, noEmit: true },
				include: ['src/**/*'],
				references: [{ path: './cdk-blocks' }],
			}),
			'cdk-blocks/tsconfig.json': JSON.stringify({
				compilerOptions: {
					...strictProject,
					composite: true,
					emitDeclarationOnly: true,
					outDir: '../node_modules/.tmp/cdk-blocks',
					rootDir: '..',
				},
				include: ['**/*'],
			}),
			'cdk-blocks/index.ts': `import { config, secret } from 'aws-cdk-blocks';${schemas}`,
			'src/app.ts': `import { config } from '@aws-cdk-blocks/hosting';
import { z } from 'zod';
export const banner = config('BANNER', { schema: z.object({ text: z.string().nullable() }) });
`,
		});
		const zod = dirname(createRequire(import.meta.url).resolve('zod/package.json'));
		const { mkdir } = await import('node:fs/promises');
		await mkdir(join(cwd, 'node_modules'));
		await symlink(zod, join(cwd, 'node_modules', 'zod'), 'junction');
		const expected = {
			config: {
				BANNER: '{ text: string | null; }',
				LIMITS: '{ max: number | null; label?: string | undefined; }',
				TAGS: '(string | null)[]',
			},
			secret: { KEYS: '{ [x: string]: string | undefined; }' },
		};
		assert.deepStrictEqual((await scanValueKeys({ cwd })).valueTypes, expected);
		// With no tsconfig at all, the defaults are strict too.
		const bare = await fixture({
			'cdk-blocks/index.ts': `import { config, secret } from 'aws-cdk-blocks';${schemas}`,
		});
		await mkdir(join(bare, 'node_modules'));
		await symlink(zod, join(bare, 'node_modules', 'zod'), 'junction');
		const { BANNER: _banner, ...backendConfig } = expected.config;
		assert.deepStrictEqual((await scanValueKeys({ cwd: bare })).valueTypes, {
			config: backendConfig,
			secret: expected.secret,
		});
	});

	void it('does not descend into node_modules / dist / .cdk-blocks', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret } from '@aws-cdk-blocks/hosting'; secret('KEEP');`,
			'node_modules/pkg/index.ts': `secret('FROM_NODE_MODULES');`,
			'dist/index.js': `secret('FROM_DIST');`,
			'.cdk-blocks/hosting-values.d.ts': `secret('FROM_BLOCKS');`,
		});
		const scan = await scanValueKeys({ cwd });
		assert.deepEqual(scan.secretKeys, ['KEEP']);
	});
});

void describe('renderHostingValuesDts()', () => {
	void it('augments the configured module specifier(s)', () => {
		const dts = renderHostingValuesDts({ secretKeys: ['A'], configKeys: ['B'] });
		for (const spec of DEFAULT_TYPEGEN_MODULES) {
			assert.ok(dts.includes(`declare module "${spec}"`), `missing augmentation for ${spec}`);
		}
		// module count == specifier count (one block each)
		assert.equal(dts.match(/declare module/g)?.length, DEFAULT_TYPEGEN_MODULES.length);
		assert.ok(dts.includes('"A": string;'));
		assert.ok(dts.includes('"B": string;'));
		assert.ok(dts.includes('export {};'), 'must be a module (augmentation, not ambient)');
	});

	void it('emits empty interfaces when there are no keys (stays `string`)', () => {
		const dts = renderHostingValuesDts({ secretKeys: [], configKeys: [] });
		assert.ok(dts.includes('interface HostingSecretRegistry {}'));
		assert.ok(dts.includes('interface HostingConfigRegistry {}'));
	});
});

void describe('generateHostingValuesDts()', () => {
	void it('writes the file, then reports upToDate on a re-run (deterministic)', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret, config } from '@aws-cdk-blocks/hosting'; secret('K1'); config('C1');`,
		});
		const first = await generateHostingValuesDts({ cwd });
		assert.equal(first.upToDate, false); // did not exist
		const onDisk = await readFile(first.outFile, 'utf-8');
		assert.equal(onDisk, first.content);

		const second = await generateHostingValuesDts({ cwd });
		assert.equal(second.upToDate, true);
		assert.equal(second.content, first.content);
	});

	void it('check mode does not write and flags staleness via exit code', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret } from '@aws-cdk-blocks/hosting'; secret('NEW_KEY');`,
		});
		const messages: string[] = [];
		// No file yet → stale → exit 1, nothing written.
		const code = await runTypegenCli(['--check', '--cwd', cwd], {
			log: (m) => messages.push(m),
			error: (m) => messages.push(m),
		});
		assert.equal(code, 1);
		assert.ok(messages.some((m) => /out of date/.test(m)));
		await assert.rejects(readFile(join(cwd, '.cdk-blocks', 'hosting-values.d.ts'), 'utf-8'));

		// Generate, then --check passes.
		await runTypegenCli(['--cwd', cwd], { log: () => {}, error: () => {} });
		const code2 = await runTypegenCli(['--check', '--cwd', cwd], { log: () => {}, error: () => {} });
		assert.equal(code2, 0);
	});
});

void describe('hosting-typegen without a usable typescript', () => {
	/** Runs the bin on an app that declares a key, with `import('typescript')` resolved to `typescriptUrl`. */
	async function runBin(typescriptUrl: string, ...args: string[]) {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret } from '@aws-cdk-blocks/hosting'; secret('K');`,
		});
		const hook = `import { registerHooks } from 'node:module';
registerHooks({ resolve: (specifier, context, next) =>
	specifier === 'typescript' ? { url: ${JSON.stringify(typescriptUrl)}, shortCircuit: true } : next(specifier, context) });`;
		const bin = fileURLToPath(new URL('./typegen-cli-bin.js', import.meta.url));
		const run = spawnSync(
			process.execPath,
			['--import', `data:text/javascript,${encodeURIComponent(hook)}`, bin, '--cwd', cwd, ...args],
			{ encoding: 'utf-8' },
		);
		await assert.rejects(readFile(join(cwd, '.cdk-blocks', 'hosting-values.d.ts')), { code: 'ENOENT' });
		return run;
	}

	// All that the `typescript` entry of TypeScript 7 exports.
	const typescript7 = `data:text/javascript,${encodeURIComponent(
		`export const version = '7.1.2'; export const versionMajorMinor = '7.1'; export default { version, versionMajorMinor };`,
	)}`;

	void it('skips a plain run on TypeScript 7 and says how to add the API', async () => {
		const run = await runBin(typescript7);
		assert.strictEqual(run.status, 0, run.stderr);
		assert.match(run.stderr, /can't use typescript 7\.1\.2/);
		assert.match(run.stderr, /typescript@npm:@typescript\/typescript6@\^6/);
	});

	void it('fails --check on TypeScript 7, because nothing was verified', async () => {
		const run = await runBin(typescript7, '--check');
		assert.strictEqual(run.status, 1);
		assert.match(run.stderr, /can't use typescript 7\.1\.2/);
	});

	void it('skips a plain run when typescript is missing, and suggests a version typegen can use', async () => {
		const run = await runBin('file:///missing/typescript.js');
		assert.strictEqual(run.status, 0, run.stderr);
		assert.match(run.stderr, /npm i -D typescript@6/);
	});
});

void describe('watchHostingValues()', () => {
	void it('regenerates when a scanned file changes; stop() tears down', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret } from '@aws-cdk-blocks/hosting'; secret('K1');`,
		});
		// Low debounce + poll so it is fast on both fs.watch (macOS/Windows) and the
		// polling fallback (Linux, where recursive fs.watch is unavailable).
		const stop = await watchHostingValues({ cwd, debounceMs: 20, pollMs: 50, log: () => {}, error: () => {} });
		try {
			const outFile = join(cwd, '.cdk-blocks', 'hosting-values.d.ts');
			assert.ok((await readFile(outFile, 'utf-8')).includes('"K1": string;'));

			// Add a new key → the watcher should regenerate with it.
			const updated = await rewriteUntil(
				join(cwd, 'cdk-blocks', 'index.cdk.ts'),
				`import { secret, config } from '@aws-cdk-blocks/hosting'; secret('K1'); config('C2');`,
				async () => {
					const c = await readFile(outFile, 'utf-8').catch(() => '');
					return c.includes('"C2": string;') ? c : null;
				},
			);
			assert.ok(updated, 'watcher did not regenerate with the new config key');
		} finally {
			stop();
		}
	});

	void it('picks up the first key added to an app that declared none', async () => {
		const cwd = await fixture({ 'cdk-blocks/index.cdk.ts': `export const a = 1;` });
		const stop = await watchHostingValues({ cwd, debounceMs: 20, pollMs: 50, log: () => {}, error: () => {} });
		try {
			const outFile = join(cwd, '.cdk-blocks', 'hosting-values.d.ts');
			const updated = await rewriteUntil(
				join(cwd, 'cdk-blocks', 'index.cdk.ts'),
				`import { secret } from '@aws-cdk-blocks/hosting'; secret('K1');`,
				async () => {
					const c = await readFile(outFile, 'utf-8').catch(() => '');
					return c.includes('"K1": string;') ? c : null;
				},
			);
			assert.ok(updated, 'watcher did not regenerate with the first key');
		} finally {
			stop();
		}
	});

	void it('does not start watching when the signal is aborted during the first scan', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret } from '@aws-cdk-blocks/hosting'; secret('K1');`,
		});
		const controller = new AbortController();
		const logs: string[] = [];
		await watchHostingValues({
			cwd,
			signal: controller.signal,
			// The first scan writes the file and logs it; abort there, as Ctrl-C would mid-scan.
			log: (m) => {
				logs.push(m);
				if (m.includes('regenerated')) controller.abort();
			},
			error: () => {},
		});
		assert.ok(controller.signal.aborted, 'the first scan should have aborted the signal');
		assert.ok(!logs.some((m) => m.includes('watching')), `watcher started after abort: ${logs.join('\n')}`);
	});
});

void describe('runTypegenCli() --watch', () => {
	/** Resolve to `'timeout'` if `p` has not settled within `ms`. */
	const within = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> =>
		Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms).unref())]);

	void it('resolves 0 when the signal is aborted during the first scan', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret } from '@aws-cdk-blocks/hosting'; secret('K1');`,
		});
		const controller = new AbortController();
		const run = runTypegenCli(['--watch', '--cwd', cwd], {
			signal: controller.signal,
			log: (m) => {
				if (m.includes('regenerated')) controller.abort();
			},
			error: () => {},
		});
		assert.strictEqual(await within(run, 3000), 0);
	});

	void it('resolves 0 when the signal is already aborted', async () => {
		const cwd = await fixture({
			'cdk-blocks/index.cdk.ts': `import { secret } from '@aws-cdk-blocks/hosting'; secret('K1');`,
		});
		const run = runTypegenCli(['--watch', '--cwd', cwd], {
			signal: AbortSignal.abort(),
			log: () => {},
			error: () => {},
		});
		assert.strictEqual(await within(run, 3000), 0);
	});
});

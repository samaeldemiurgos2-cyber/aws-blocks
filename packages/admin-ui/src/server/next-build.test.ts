// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'next-build.mjs');

// Runs scripts/next-build.mjs in a fixture package whose `next` counts its
// runs and fails while app/page.tsx says so.
describe('next-build.mjs', () => {
	let root: string;
	let pkg: string;
	const write = (file: string, content: string) => {
		mkdirSync(dirname(join(pkg, file)), { recursive: true });
		writeFileSync(join(pkg, file), content);
	};
	const runs = () => (existsSync(join(root, 'runs')) ? readFileSync(join(root, 'runs'), 'utf8').length : 0);
	/** Whether the script ran `next build`, and its exit code. */
	const build = (env: Record<string, string> = {}) => {
		const before = runs();
		const { status } = spawnSync(process.execPath, [join(pkg, 'scripts', 'next-build.mjs')], {
			env: { ...process.env, ...env },
		});
		return { built: runs() > before, status };
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'next-build-'));
		pkg = join(root, 'packages', 'admin-ui');
		mkdirSync(join(pkg, 'scripts'), { recursive: true });
		cpSync(SCRIPT, join(pkg, 'scripts', 'next-build.mjs'));
		write(
			'node_modules/next/dist/bin/next',
			`const { appendFileSync, mkdirSync, readFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(join(root, 'runs'))}, '.');
mkdirSync('.next/cache', { recursive: true });
process.exit(readFileSync('app/page.tsx', 'utf8').includes('broken') ? 1 : 0);
`,
		);
		write('../../node_modules/.package-lock.json', '{}');
		write('app/page.tsx', 'page');
		write('dist/server/start.js', 'server');
		assert.deepStrictEqual(build(), { built: true, status: 0 });
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it('skips next build when nothing changed, or only Markdown, build info and next-env.d.ts did', () => {
		assert.deepStrictEqual(build(), { built: false, status: 0 });
		write('README.md', 'docs');
		write('dist/.tsbuildinfo', '{}');
		write('next-env.d.ts', 'import "./.next/dev/types/routes.d.ts";');
		assert.deepStrictEqual(build(), { built: false, status: 0 });
	});

	it('builds again after each kind of input changed', () => {
		const changes: Record<string, () => void> = {
			'a source file': () => write('app/page.tsx', 'page 2'),
			'a new file': () => write('app/new.tsx', 'new'),
			'the compiled server': () => write('dist/server/start.js', 'server 2'),
			'the installed packages': () => write('../../node_modules/.package-lock.json', '{"packages":{}}'),
			'a deleted .next': () => rmSync(join(pkg, '.next'), { recursive: true }),
		};
		for (const [name, change] of Object.entries(changes)) {
			change();
			assert.deepStrictEqual(build(), { built: true, status: 0 }, name);
			assert.deepStrictEqual(build(), { built: false, status: 0 }, `${name}, second run`);
		}
		assert.deepStrictEqual(build({ NEXT_PUBLIC_PROBE: '1' }), { built: true, status: 0 }, 'an environment variable');
	});

	it('fails on every run until the failure is fixed', () => {
		write('app/page.tsx', 'broken');
		assert.deepStrictEqual(build(), { built: true, status: 1 });
		assert.deepStrictEqual(build(), { built: true, status: 1 });
		write('app/page.tsx', 'page');
		assert.deepStrictEqual(build(), { built: true, status: 0 });
	});
});

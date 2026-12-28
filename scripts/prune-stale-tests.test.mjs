// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

describe('prune-stale-tests', () => {
	let root;
	const write = (...files) => {
		for (const file of files) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), '');
		}
	};
	const has = (file) => existsSync(join(root, file));
	// The script finds packages/ next to its own directory, so a copy works on the fixture.
	const prune = () =>
		execFileSync(process.execPath, [join(root, 'scripts', 'prune-stale-tests.mjs')], { encoding: 'utf8' });

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'prune-stale-tests-'));
		mkdirSync(join(root, 'scripts'));
		cpSync(join(import.meta.dirname, 'prune-stale-tests.mjs'), join(root, 'scripts', 'prune-stale-tests.mjs'));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it('removes every output of a test without a source, and the build info that lists it', () => {
		const outputs = ['.js', '.js.map', '.d.ts', '.d.ts.map'].map((ext) => `packages/a/dist/nested/gone.test${ext}`);
		write('packages/a/src/index.ts', 'packages/a/tsconfig.tsbuildinfo', 'packages/a/dist/.tsbuildinfo', ...outputs);
		assert.match(prune(), /packages\/a\/dist\/nested[/\\]gone\.test\.js/);
		assert.deepStrictEqual(outputs.filter(has), []);
		assert.ok(!has('packages/a/tsconfig.tsbuildinfo'));
		assert.ok(!has('packages/a/dist/.tsbuildinfo'));
	});

	it('keeps tests that have a .ts or .tsx source, other output, and the build info', () => {
		const kept = [
			'packages/a/dist/one.test.js',
			'packages/a/dist/two.test.js',
			'packages/a/dist/removed-module.js',
			'packages/a/tsconfig.tsbuildinfo',
		];
		write('packages/a/src/one.test.ts', 'packages/a/src/two.test.tsx', ...kept);
		assert.strictEqual(prune(), '');
		assert.deepStrictEqual(kept.filter(has), kept);
	});

	it('leaves a package that is not built, or has no src, alone', () => {
		write('packages/unbuilt/src/index.ts', 'packages/prebuilt/dist/kept.test.js');
		assert.strictEqual(prune(), '');
		assert.ok(has('packages/prebuilt/dist/kept.test.js'));
	});
});

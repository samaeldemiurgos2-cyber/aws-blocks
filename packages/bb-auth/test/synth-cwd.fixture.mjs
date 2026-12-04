// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { synthBlocksApp } from '../dist/test-support/blocks-app-synth.js';
import { synthCasesUnderCdkConditions } from '../dist/test-support/cdk-synth.js';
import { synthGuarded } from '../dist/test-support/guard-synth.js';

test('relative CDK output path seen by each synth child', (t) => {
	const dist = fileURLToPath(new URL('../dist', import.meta.url));
	const fileCwd = process.cwd();
	const expectedCwd = process.env.CDK_OUTDIR ? dist : fileCwd;
	const appDir = mkdtempSync(join(tmpdir(), 'auth-synth-cwd-'));
	t.after(() => {
		process.chdir(fileCwd);
		rmSync(appDir, { recursive: true, force: true });
	});
	// The default belongs to the test file, not to whichever cwd it later enters.
	process.chdir(appDir);

	// Report the resolved output from the actual child, without paying for CDK synth.
	const probe = join(appDir, 'report-outdir.cjs');
	writeFileSync(probe, "process.stderr.write(require('node:path').resolve(process.env.CDK_OUTDIR)); process.exit(0);");
	const env = { CDK_OUTDIR: 'cdk.out', NODE_OPTIONS: `--require ${JSON.stringify(probe)}` };
	const options = { appDir, build: '', env };
	assert.equal(synthGuarded(options).stderr, join(expectedCwd, env.CDK_OUTDIR));
	assert.equal(synthBlocksApp(options).stderr, join(expectedCwd, env.CDK_OUTDIR));
	assert.equal(synthGuarded({ ...options, cwd: appDir }).stderr, join(process.cwd(), env.CDK_OUTDIR));

	// The snapshot launcher inherits cwd and env. Emit one report per process: two cases
	// can only succeed if the explicit CDK output makes the batch use separate children.
	writeFileSync(probe, `
		const report = { cwd: process.cwd(), rebaseline: process.env.BLOCKS_AUTH_REBASELINE };
		require('node:fs').writeSync(1, '__CDK_SYNTH__' + JSON.stringify({ report }) + '\\n');
		process.exit(0);
	`);
	const overrides = {
		NODE_OPTIONS: env.NODE_OPTIONS,
		BLOCKS_AUTH_REBASELINE: 'fixture',
		...(process.env.CDK_OUTDIR ? {} : { CDK_PERF_COUNTERS_FILE: 'perf.json' }),
	};
	for (const [key, value] of Object.entries(overrides)) {
		const prior = process.env[key];
		t.after(() => {
			if (prior === undefined) delete process.env[key];
			else process.env[key] = prior;
		});
		process.env[key] = value;
	}
	const results = synthCasesUnderCdkConditions('', [{ build: '' }, { build: '' }]);
	const expected = { cwd: process.cwd(), rebaseline: 'fixture' };
	assert.deepEqual(results.map(({ report }) => report), [expected, expected]);
});

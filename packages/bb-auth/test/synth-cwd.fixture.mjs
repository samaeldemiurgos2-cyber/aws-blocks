// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { synthBlocksApp } from '../dist/test-support/blocks-app-synth.js';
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
});

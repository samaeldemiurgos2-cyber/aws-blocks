// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for scripts/ci/e2e-account-load.mjs, run against a fake `aws` CLI.
//
// Run: node --test scripts/ci/e2e-account-load.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./e2e-account-load.mjs', import.meta.url));

// Answers `list-stacks` with FAKE_STACKS and `get-rest-apis` with FAKE_APIS
// (JSON), or fails a call whose FAKE_*_ERROR is set. Logs each call's arguments.
const FAKE_AWS = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_AWS_LOG, JSON.stringify(args) + '\\n');
const answer = (out, err) => {
	if (err) { process.stderr.write(err + '\\n'); process.exit(254); }
	process.stdout.write(out);
};
if (args[1] === 'list-stacks') answer(process.env.FAKE_STACKS, process.env.FAKE_STACKS_ERROR);
else if (args[1] === 'get-rest-apis') answer(process.env.FAKE_APIS, process.env.FAKE_APIS_ERROR);
else { process.stderr.write('unexpected call\\n'); process.exit(2); }
`;

function run({ stacks = [], apis = [], stacksError = '', apisError = '', label } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'e2e-account-load-'));
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	writeFileSync(join(bin, 'aws'), FAKE_AWS);
	chmodSync(join(bin, 'aws'), 0o755);
	const logPath = join(dir, 'calls.log');
	const summaryPath = join(dir, 'summary.md');
	writeFileSync(logPath, '');
	const r = spawnSync(process.execPath, [SCRIPT, ...(label ? [label] : [])], {
		encoding: 'utf8',
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			FAKE_AWS_LOG: logPath,
			FAKE_STACKS: JSON.stringify(stacks),
			FAKE_APIS: JSON.stringify(apis),
			FAKE_STACKS_ERROR: stacksError,
			FAKE_APIS_ERROR: apisError,
			GITHUB_STEP_SUMMARY: summaryPath,
		},
	});
	return {
		...r,
		out: r.stdout + r.stderr,
		calls: readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
		summary: existsSync(summaryPath) ? readFileSync(summaryPath, 'utf8') : '',
	};
}

describe('e2e-account-load.mjs', () => {
	it('logs the deletes in flight, the DELETE_FAILED stacks and the EDGE REST APIs', () => {
		const r = run({
			stacks: ['DELETE_IN_PROGRESS', 'DELETE_FAILED', 'DELETE_IN_PROGRESS'],
			apis: [['EDGE'], ['REGIONAL'], ['EDGE'], null],
			label: 'spa',
		});
		assert.equal(r.status, 0, r.out);
		const line =
			'Account load at deploy start (spa): 2 stack deletes in flight, 1 DELETE_FAILED, 2 of 120 EDGE REST APIs (4 REST APIs in all).';
		assert.ok(r.out.includes(`::notice title=E2E account load::${line}\n`), r.out);
		assert.equal(r.summary, `- ${line}\n`);
		assert.doesNotMatch(r.out, /::warning/);
	});

	it('asks for root stacks mid-delete or stuck, and for every REST API', () => {
		const r = run();
		const [list, apis] = r.calls;
		assert.deepEqual(list.slice(0, 5), ['cloudformation', 'list-stacks', '--stack-status-filter', 'DELETE_IN_PROGRESS', 'DELETE_FAILED']);
		assert.equal(list[list.indexOf('--query') + 1], 'StackSummaries[?!ParentId].StackStatus');
		assert.deepEqual(apis.slice(0, 2), ['apigateway', 'get-rest-apis']);
		assert.match(r.out, /: 0 stack deletes in flight, 0 DELETE_FAILED, 0 of 120 EDGE REST APIs \(0 REST APIs in all\)\./);
	});

	it('warns and still exits 0 when a listing fails, masking account ids', () => {
		const r = run({
			stacksError: 'An error occurred (AccessDenied) when calling ListStacks: arn:aws:sts::123456789012:assumed-role/x is not authorized',
			apis: [['EDGE']],
		});
		assert.equal(r.status, 0, r.out);
		assert.match(r.out, /::notice title=E2E account load::Account load at deploy start: stack deletes unknown, 1 of 120 EDGE REST APIs/);
		assert.match(r.out, /::warning title=E2E account load::could not list the stacks: .*AccessDenied.*arn:aws:sts::\*\*\*:assumed-role/);
		assert.doesNotMatch(r.out, /123456789012/);
	});

	it('never reads a failed REST API count as zero', () => {
		const r = run({ apisError: 'An error occurred (TooManyRequestsException) when calling GetRestApis: Too Many Requests' });
		assert.equal(r.status, 0, r.out);
		assert.match(r.out, /0 DELETE_FAILED, REST APIs unknown\./);
		assert.match(r.out, /::warning title=E2E account load::could not count the REST APIs: .*TooManyRequests/);
	});
});

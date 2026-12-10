#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Logs how busy the E2E account is as a job starts its deploy: the stack
// deletes in flight (earlier jobs' teardowns that E2E Teardown Verify is still
// waiting for, other PRs' runs, the sweeper), the stacks stuck in
// DELETE_FAILED, and the REST APIs against the EDGE quota (120 per region).
// API Gateway allows about one REST API delete per 30 seconds per account, so
// these show whether a deploy shares the account with deletes that slow it or
// fail it (a create needs EDGE quota headroom).
//
// Usage: node scripts/ci/e2e-account-load.mjs [<label>]
//
// Prints one `::notice` line, so every leg's numbers show among the run's
// annotations, and adds it to $GITHUB_STEP_SUMMARY. It only measures: a listing
// that fails is a warning naming the CLI's message (account ids masked), and it
// always exits 0.
//
// Tests: node --test scripts/ci/e2e-account-load.test.mjs

import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const label = process.argv[2] ? ` (${process.argv[2]})` : '';
const EDGE_CAP = 120;

// The reason of a failed call, without account ids: the log of a public
// repository is public.
const reason = (r) => ((r.error?.message ?? r.stderr ?? '').trim() || `aws exited ${r.status}`).replace(/\d{12}/g, '***');

function aws(...args) {
	const r = spawnSync('aws', [...args, '--output', 'json', '--cli-read-timeout', '20'], {
		encoding: 'utf8',
		timeout: 60_000,
		// More attempts than the CLI default, so one throttled call doesn't lose the numbers.
		env: { ...process.env, AWS_RETRY_MODE: 'adaptive', AWS_MAX_ATTEMPTS: '8' },
	});
	if (r.status !== 0 || r.error) return { err: reason(r) };
	try {
		return { value: JSON.parse(r.stdout || 'null') };
	} catch {
		return { err: 'the CLI printed no JSON' };
	}
}

const parts = [];
const warnings = [];

// Root stacks only: a nested stack is deleted with its root.
const stacks = aws(
	'cloudformation',
	'list-stacks',
	'--stack-status-filter',
	'DELETE_IN_PROGRESS',
	'DELETE_FAILED',
	'--query',
	'StackSummaries[?!ParentId].StackStatus',
);
if (Array.isArray(stacks.value)) {
	const count = (status) => stacks.value.filter((s) => s === status).length;
	parts.push(`${count('DELETE_IN_PROGRESS')} stack deletes in flight`, `${count('DELETE_FAILED')} DELETE_FAILED`);
} else {
	parts.push('stack deletes unknown');
	warnings.push(`could not list the stacks: ${stacks.err ?? 'not a list'}`);
}

// get-rest-apis pages through every API itself.
const apis = aws('apigateway', 'get-rest-apis', '--page-size', '500', '--query', 'items[].endpointConfiguration.types');
if (Array.isArray(apis.value)) {
	const edge = apis.value.filter((types) => Array.isArray(types) && types.includes('EDGE')).length;
	parts.push(`${edge} of ${EDGE_CAP} EDGE REST APIs (${apis.value.length} REST APIs in all)`);
} else {
	parts.push('REST APIs unknown');
	warnings.push(`could not count the REST APIs: ${apis.err ?? 'not a list'}`);
}

const line = `Account load at deploy start${label}: ${parts.join(', ')}.`;
console.log(`::notice title=E2E account load::${line}`);
for (const w of warnings) console.log(`::warning title=E2E account load::${w}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for scripts/ci/e2e-stack-wait.mjs, run against a fake `aws` CLI.
//
// Run: node --test scripts/ci/e2e-stack-wait.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./e2e-stack-wait.mjs', import.meta.url));

// A stand-in for the AWS CLI. Each stack plays a script of statuses, one per
// describe-stacks call (the last one repeats; 'gone' = does not exist). A
// delete-stack call switches to the next script in `afterDelete`.
// list-stack-resources (the DELETE_FAILED query) returns `failed`. list-stacks
// returns `list` (or fails with `listError`). Each logged call ends with its time.
// `buckets` maps a bucket to its object keys, with the keys that can't be
// deleted in `locked`; a stack with a `bucket` that still holds objects stays
// DELETE_FAILED when its delete is re-issued.
const FAKE_AWS = `#!/usr/bin/env node
const fs = require('node:fs');
const statePath = process.env.FAKE_AWS_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_AWS_LOG, JSON.stringify([...args, Date.now()]) + '\\n');
const name = args[args.indexOf('--stack-name') + 1];
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(254); };
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const s = state.stacks[name];
const gone = () => fail('An error occurred (ValidationError) when calling the ' + args[1] + ' operation: Stack with id ' + name + ' does not exist');
const play = (list) => (list.length > 1 ? list.shift() : list[0]);
const bucket = args[args.indexOf('--bucket') + 1];
switch (args[1]) {
	case 'describe-stacks': {
		if (!s) gone();
		const st = play(s.statuses);
		save();
		if (st === 'gone') gone();
		if (st.startsWith('error:')) fail(st.slice(6));
		process.stdout.write(JSON.stringify(st));
		break;
	}
	case 'delete-stack':
		if (!s) gone();
		if (s.deleteError) fail(s.deleteError);
		if (s.bucket && state.buckets[s.bucket].length) break;
		if (s.afterDelete && s.afterDelete.length) s.statuses = s.afterDelete.shift();
		save();
		break;
	case 'list-stacks':
		if (state.listError) fail(state.listError);
		process.stdout.write(JSON.stringify(state.list || []));
		break;
	case 'list-stack-resources':
		if (!s || s.statuses[0] === 'gone') gone();
		process.stdout.write(JSON.stringify(s.failed || []));
		break;
	case 'get-caller-identity':
		process.stdout.write('"111122223333"');
		break;
	case 'list-object-versions': {
		if (args[args.indexOf('--expected-bucket-owner') + 1] !== '111122223333') fail('AccessDenied');
		if (!args.includes('--no-paginate')) fail('expected one raw page');
		const keys = state.buckets[bucket].slice(0, 1000);
		const entries = keys.map((Key) => ({ Key, VersionId: 'null', IsLatest: true }));
		// The last key is a delete marker.
		process.stdout.write(JSON.stringify(keys.length ? { Versions: entries.slice(0, -1), DeleteMarkers: entries.slice(-1) } : {}));
		break;
	}
	case 'delete-objects': {
		if (args[args.indexOf('--expected-bucket-owner') + 1] !== '111122223333') fail('AccessDenied');
		const { Objects } = JSON.parse(fs.readFileSync(args[args.indexOf('--delete') + 1].replace('file://', ''), 'utf8'));
		if (Objects.length > 1000) fail('MalformedXML');
		const locked = Objects.filter((o) => (state.locked || []).includes(o.Key));
		const removed = new Set(Objects.filter((o) => !locked.includes(o)).map((o) => o.Key));
		state.buckets[bucket] = state.buckets[bucket].filter((key) => !removed.has(key));
		save();
		// Like the CLI, prints nothing when a quiet delete had no errors.
		if (locked.length) process.stdout.write(JSON.stringify({ Errors: locked.map(({ Key }) => ({ Key, Code: 'AccessDenied', Message: 'Access Denied' })) }));
		break;
	}
	default:
		fail('unexpected call: ' + args.join(' '));
}
`;

function run(argv, { stacks = {}, buckets = {}, locked, list, listError, budget = '30', delays = '0,0', handover, handoverDir } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'e2e-stack-wait-'));
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	writeFileSync(join(bin, 'aws'), FAKE_AWS);
	chmodSync(join(bin, 'aws'), 0o755);
	const statePath = join(dir, 'state.json');
	const logPath = join(dir, 'calls.log');
	const summaryPath = join(dir, 'summary.md');
	writeFileSync(statePath, JSON.stringify({ stacks, buckets, locked, list, listError }));
	// Each hand-over file's content, written to a file passed with --handover.
	for (const [i, content] of (handover ?? []).entries()) {
		const file = join(dir, `handover-${i}.txt`);
		writeFileSync(file, content);
		argv = ['--handover', file, ...argv];
	}
	// { files: { name: content }, index, accounts }, passed with --handover-dir.
	if (handoverDir) {
		const hd = join(dir, 'handover');
		mkdirSync(hd);
		for (const [name, content] of Object.entries(handoverDir.files)) writeFileSync(join(hd, name), content);
		argv = ['--handover-dir', handoverDir.missing ? join(dir, 'none') : hd, '--account-index', handoverDir.index, '--accounts', handoverDir.accounts, ...argv];
	}
	writeFileSync(logPath, '');
	const r = spawnSync(process.execPath, [SCRIPT, ...argv], {
		encoding: 'utf8',
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			FAKE_AWS_STATE: statePath,
			FAKE_AWS_LOG: logPath,
			E2E_WAIT_BUDGET_SECONDS: budget,
			E2E_WAIT_POLL_MS: '10',
			E2E_WAIT_RETRY_DELAYS_MS: delays,
			GITHUB_STEP_SUMMARY: summaryPath,
		},
	});
	const calls = readFileSync(logPath, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	return {
		...r,
		out: r.stdout + r.stderr,
		calls,
		summary: existsSync(summaryPath) ? readFileSync(summaryPath, 'utf8') : '',
	};
}

const deletes = (calls) => calls.filter((c) => c[1] === 'delete-stack').map((c) => c[c.indexOf('--stack-name') + 1]);
const A = 'bb-test-runner-k3x9q2-pr-9-1';
const B = 'bb-test-prod-pr-9-1-runner-k3x9q2';

describe('e2e-stack-wait.mjs', () => {
	it('does nothing when no stack is given', () => {
		const r = run([]);
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(r.calls, []);
	});

	it('refuses an argument that is not a stack name, before any AWS call', () => {
		const r = run([A, 'x; rm -rf /']);
		assert.equal(r.status, 2, r.out);
		assert.deepEqual(r.calls, []);
	});

	it('waits until every stack is gone, and splits space-separated names', () => {
		const r = run([`${A} ${B}`], {
			stacks: {
				[A]: { statuses: ['DELETE_IN_PROGRESS', 'DELETE_IN_PROGRESS', 'gone'] },
				[B]: { statuses: ['DELETE_IN_PROGRESS', 'gone'] },
			},
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), []);
		assert.match(r.out, new RegExp(`${A}: deleted`));
		assert.match(r.out, new RegExp(`${B}: deleted`));
		assert.match(r.summary, /### E2E teardown: 2 stacks deleted/);
		assert.match(r.summary, new RegExp(`\\| \`${A}\` \\| deleted \\|`));
	});

	it('re-issues the delete of a stack that lands in DELETE_FAILED, and passes once it is gone', () => {
		const r = run([A], {
			stacks: { [A]: { statuses: ['DELETE_IN_PROGRESS', 'DELETE_FAILED'], afterDelete: [['DELETE_IN_PROGRESS', 'gone']] } },
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [A]);
		assert.match(r.summary, new RegExp(`\\| \`${A}\` \\| deleted \\| [0-9.]+ \\| 1 \\|`));
	});

	it('fails, naming the stack and what blocked it, when the delete keeps failing', () => {
		const reason = 'Too Many Requests (Service: ApiGateway, Status Code: 429)';
		const r = run([A, B], {
			stacks: {
				[A]: {
					statuses: ['DELETE_FAILED'],
					afterDelete: [['DELETE_FAILED'], ['DELETE_FAILED']],
					failed: [['DefaultComputeAPI5E5CE44A', 'AWS::ApiGateway::RestApi', reason]],
				},
				[B]: { statuses: ['gone'] },
			},
		});
		assert.equal(r.status, 1, r.out);
		// Two retries (the default delays), then it gives up.
		assert.deepEqual(deletes(r.calls), [A, A]);
		assert.match(r.out, new RegExp(`::error title=E2E teardown verify::${A}: DELETE_FAILED\\. Blocked by DefaultComputeAPI5E5CE44A \\(AWS::ApiGateway::RestApi\\): Too Many Requests`));
		assert.doesNotMatch(r.out, new RegExp(`::error.*${B}`));
		assert.match(r.summary, /### E2E teardown: 1 of 2 stacks not deleted/);
		// Three failed deletes (the first and two retries), each throttled.
		assert.match(r.summary, new RegExp(`\\| \`${A}\` \\| \\*\\*DELETE_FAILED\\*\\* \\| - \\| 2 \\| 3 \\| DefaultComputeAPI5E5CE44A`));
		assert.match(r.summary, /429s: failed API Gateway resource deletes throttled \(Too Many Requests\), 3 in all\./);
		assert.match(r.out, /::notice title=E2E teardown verify::API Gateway 429s on resource deletes: 3 in 2 stacks\./);
		assert.match(r.summary, /cleanup-stacks\.yml reclaims/);
	});

	it('fails within its budget when a delete never finishes', () => {
		const started = Date.now();
		const r = run([A], { stacks: { [A]: { statuses: ['DELETE_IN_PROGRESS'] } }, budget: '1' });
		assert.equal(r.status, 1, r.out);
		assert.ok(Date.now() - started < 15_000);
		assert.match(r.out, new RegExp(`::error title=E2E teardown verify::${A}: not deleted after [0-9.]+ min \\(DELETE_IN_PROGRESS\\)`));
	});

	it('issues the delete of a stack whose delete never started', () => {
		const r = run([A], { stacks: { [A]: { statuses: ['CREATE_COMPLETE'], afterDelete: [['DELETE_IN_PROGRESS', 'gone']] } } });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [A]);
	});

	it('fails when the delete of a stack does not start even when issued again', () => {
		const r = run([A], { stacks: { [A]: { statuses: ['UPDATE_ROLLBACK_COMPLETE'] } } });
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(deletes(r.calls), [A]);
		assert.match(r.out, /UPDATE_ROLLBACK_COMPLETE, the delete did not start/);
	});

	it('backs off before it re-issues a delete, and does not count the status lagging behind it', () => {
		const started = Date.now();
		const r = run([A], {
			stacks: { [A]: { statuses: ['DELETE_FAILED'], afterDelete: [['DELETE_FAILED', 'DELETE_IN_PROGRESS', 'gone']] } },
			// One retry: a lagging DELETE_FAILED counted as a failure would end it.
			delays: '400',
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [A]);
		assert.ok(Date.now() - started >= 400, 'waited the backoff');
	});

	it('restarts the backoff when a stack fails again after someone else re-issued its delete', () => {
		const r = run([A], {
			stacks: {
				[A]: {
					statuses: ['DELETE_FAILED', ...Array(10).fill('DELETE_IN_PROGRESS'), 'DELETE_FAILED'],
					afterDelete: [['gone']],
				},
			},
			delays: '400,400',
		});
		assert.equal(r.status, 0, r.out);
		const describes = r.calls.filter((c) => c[1] === 'describe-stacks');
		const del = r.calls.find((c) => c[1] === 'delete-stack');
		// The 12th DescribeStacks saw the second DELETE_FAILED.
		assert.ok(del.at(-1) - describes[11].at(-1) >= 400, 'a fresh backoff after the second failure');
	});

	it('fails at once on an error polling cannot clear', () => {
		const started = Date.now();
		const r = run([A], {
			stacks: { [A]: { statuses: ['error:An error occurred (AccessDenied) when calling the DescribeStacks operation'] } },
			budget: '30',
		});
		assert.equal(r.status, 1, r.out);
		assert.ok(Date.now() - started < 15_000);
		assert.match(r.out, /::error title=E2E teardown verify::.*cannot check it: unknown \(.*AccessDenied/);
	});

	it('keeps its backoff through a throttled DescribeStacks', () => {
		const throttled = 'error:An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded';
		const r = run([A], {
			stacks: { [A]: { statuses: ['DELETE_FAILED', ...Array(10).fill(throttled), 'DELETE_FAILED'], afterDelete: [['gone']] } },
			delays: '400,400',
		});
		assert.equal(r.status, 0, r.out);
		const describes = r.calls.filter((c) => c[1] === 'describe-stacks');
		const del = r.calls.find((c) => c[1] === 'delete-stack');
		// Re-issued at the first DELETE_FAILED poll after the backoff, not 400 ms after the 12th.
		assert.ok(del.at(-1) - describes[11].at(-1) < 400, 'the backoff did not restart');
	});

	it('polls through a throttled DescribeStacks', () => {
		const r = run([A], {
			stacks: {
				[A]: {
					statuses: [
						'error:An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded',
						'DELETE_IN_PROGRESS',
						'gone',
					],
				},
			},
		});
		assert.equal(r.status, 0, r.out);
	});

	it('lengthens the backoff before a re-issued delete by up to 40% at random', () => {
		const r = run([A], { stacks: { [A]: { statuses: ['DELETE_FAILED', 'gone'] } }, delays: '100000' });
		assert.equal(r.status, 0, r.out);
		const wait = Number(r.out.match(/retrying in (\d+) s\./)[1]);
		assert.ok(wait >= 100 && wait <= 140, `${wait} s is not 100-140 s`);
	});
});

// E2E Hosting legs hand over `<sandbox id>@<suffix> <stacks left>...`.
describe('e2e-stack-wait.mjs --handover', () => {
	const ID = 'runner-k3x9q2';
	const SPA = `blocks-hosting-spa-${ID}-pr-9-spa`;
	const ALB = `blocks-hosting-spa-${ID}-pr-9-spa-alb`;
	const OTHER = 'blocks-hosting-spa-runner-zz8y7w-pr-9-spa';
	const listed = (...names) => names.map((StackName) => ({ StackName }));

	it('waits for the handed-over stacks', () => {
		const r = run([], {
			handover: [`${ID}@pr-9-spa ${SPA}\n`],
			stacks: { [SPA]: { statuses: ['DELETE_IN_PROGRESS', 'gone'] } },
			list: listed(SPA, OTHER),
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), []);
		assert.match(r.summary, /### E2E teardown: 1 stacks deleted/);
		assert.doesNotMatch(r.out, /::warning/);
	});

	it("lists the account and waits for a checkout's stack its teardown did not hand over, but not another checkout's", () => {
		const r = run([], {
			handover: [`${ID}@pr-9-spa\n`],
			// Left CREATE_COMPLETE: the teardown's delete was refused.
			stacks: { [SPA]: { statuses: ['CREATE_COMPLETE'], afterDelete: [['DELETE_IN_PROGRESS', 'gone']] } },
			list: [...listed(SPA, OTHER), { StackName: `${SPA}-Nested-1AB`, ParentId: 'arn:parent' }],
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [SPA]);
		assert.match(r.out, new RegExp(`::warning title=E2E teardown verify::${SPA} \\(from .*handover-0\\.txt\\) was not handed over`));
		assert.ok(!r.calls.some((c) => c.includes(OTHER)), 'touched another checkout');
		assert.ok(!r.calls.some((c) => c.some((a) => String(a).includes('Nested'))), 'touched a nested stack');
	});

	it('fails on a leftover stuck in DELETE_FAILED that was never handed over', () => {
		const reason = 'Too Many Requests (Service: ApiGateway, Status Code: 429)';
		const r = run([], {
			handover: [`${ID}@pr-9-spa\n`, `${ID}@pr-9-spa-alb ${ALB}\n`],
			stacks: {
				[SPA]: {
					statuses: ['DELETE_FAILED'],
					afterDelete: [['DELETE_FAILED'], ['DELETE_FAILED']],
					failed: [['DefaultComputeAPI5E5CE44A', 'AWS::ApiGateway::RestApi', reason]],
				},
				[ALB]: { statuses: ['gone'] },
			},
			list: listed(SPA),
		});
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, new RegExp(`::error title=E2E teardown verify::${SPA}: DELETE_FAILED\\. Blocked by DefaultComputeAPI5E5CE44A`));
		assert.match(r.summary, /### E2E teardown: 1 of 2 stacks not deleted/);
		assert.match(r.out, /API Gateway 429s on resource deletes: 3 in 2 stacks\./);
	});

	it('passes with one listing when nothing of the checkout is left', () => {
		const r = run([], { handover: [`${ID}@pr-9-spa\n`], list: listed(OTHER) });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(r.calls.map((c) => c[1]), ['list-stacks']);
		assert.match(r.out, /No stack is left to wait for\./);
	});

	it('fails when it cannot list the stacks, after retrying a throttle', () => {
		const listError = 'An error occurred (Throttling) when calling the ListStacks operation: Rate exceeded';
		const r = run([], { handover: [`${ID}@pr-9-spa\n`], listError, budget: '2' });
		assert.equal(r.status, 1, r.out);
		assert.ok(r.calls.filter((c) => c[1] === 'list-stacks').length > 1, 'did not retry the listing');
		assert.match(r.out, /::error title=E2E teardown verify::Could not list the stacks/);
	});

	it('still waits for the handed-over stacks when the listing fails, and fails', () => {
		const r = run([], {
			handover: [`${ID}@pr-9-spa ${SPA}\n`],
			listError: 'An error occurred (AccessDenied) when calling the ListStacks operation: denied',
			stacks: { [SPA]: { statuses: ['DELETE_IN_PROGRESS', 'gone'] } },
		});
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, new RegExp(`${SPA}: deleted`));
		assert.equal(r.calls.filter((c) => c[1] === 'list-stacks').length, 1, 'retried an error that will not clear');
	});

	for (const [what, content] of [
		['no @', `${ID} ${SPA}`],
		['a short id', `abc@pr-9-spa ${SPA}`],
		['a bad suffix', `${ID}@pr-9;rm ${SPA}`],
		['a bad stack name', `${ID}@pr-9-spa x;rm`],
	]) {
		it(`refuses a hand-over file with ${what}, before any AWS call`, () => {
			const r = run([], { handover: [content] });
			assert.equal(r.status, 2, r.out);
			assert.deepEqual(r.calls, []);
		});
	}
	it('counts only API Gateway resources, and a refused re-issue does not count the same failure twice', () => {
		const r = run([A], {
			stacks: {
				[A]: {
					statuses: ['DELETE_FAILED'],
					deleteError: 'An error occurred (ValidationError) when calling the DeleteStack operation: refused',
					failed: [
						['DefaultComputeAPI5E5CE44A', 'AWS::ApiGateway::RestApi', 'Too Many Requests (Service: ApiGateway, Status Code: 429)'],
						['Fn', 'AWS::Lambda::Function', 'TooManyRequestsException (Service: Lambda, Status Code: 429)'],
						['HttpApi', 'AWS::ApiGatewayV2::Api', 'Too Many Requests (Service: ApiGatewayV2, Status Code: 429)'],
					],
				},
			},
		});
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /API Gateway 429s on resource deletes: 2 in 1 stacks\./);
	});

	it('reads the hand-overs of its account index from a directory, also when there is only one', () => {
		const r = run([], {
			handoverDir: { files: { [`hosting-teardown-1-spa-1.txt`]: `${ID}@pr-9-spa ${SPA}\n` }, index: '1', accounts: '3' },
			stacks: { [SPA]: { statuses: ['DELETE_IN_PROGRESS', 'gone'] } },
			list: listed(SPA),
		});
		assert.equal(r.status, 0, r.out);
		assert.match(r.out, /Hand-overs for account index 1: 1\./);
		assert.match(r.out, new RegExp(`${SPA}: deleted`));
	});

	it("skips another account index's hand-overs, and has none when the directory is missing", () => {
		const other = run([], {
			handoverDir: { files: { [`hosting-teardown-2-spa-1.txt`]: `${ID}@pr-9-spa ${SPA}\n` }, index: '1', accounts: '3' },
		});
		assert.equal(other.status, 0, other.out);
		assert.match(other.out, /Hand-overs for account index 1: 0\./);
		assert.deepEqual(other.calls, []);
		const missing = run([], { handoverDir: { files: {}, missing: true, index: '0', accounts: '3' } });
		assert.equal(missing.status, 0, missing.out);
		assert.match(missing.out, /Hand-overs for account index 0: 0\./);
	});

	it('fails on a hand-over for an account index no leg checks, before any AWS call', () => {
		const r = run([], {
			handoverDir: { files: { [`hosting-teardown-3-spa-1.txt`]: `${ID}@pr-9-spa\n` }, index: '0', accounts: '3' },
		});
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /::error title=E2E teardown verify::hosting-teardown-3-spa-1\.txt is for account index 3/);
		assert.deepEqual(r.calls, []);
	});

	it('refuses a file in the hand-over directory that is not a hand-over', () => {
		const r = run([], { handoverDir: { files: { 'x;rm.txt': '' }, index: '0', accounts: '3' } });
		assert.equal(r.status, 2, r.out);
		assert.deepEqual(r.calls, []);
	});

	it("refuses a hand-over that names a stack that is not its checkout's, before any AWS call", () => {
		const r = run([], { handover: [`${ID}@pr-9-spa CDKToolkit\n`] });
		assert.equal(r.status, 2, r.out);
		assert.match(r.out, /names stacks that are not runner-k3x9q2@pr-9-spa's: CDKToolkit/);
		assert.deepEqual(r.calls, []);
	});

	it("with --pr-stacks, waits for the PR's hosting stacks no hand-over names, and only those", () => {
		const LOST = 'blocks-hosting-ssr-nuxt-runner-aa1bb2-pr-9-nuxt';
		// Live stacks Verify must leave alone: other PRs' Hosting stacks (19, 91),
		// a name without a leg after the PR, and this PR's stacks of other E2E
		// jobs, which run in parallel in pr-e2e.yml.
		const others = [
			'blocks-hosting-spa-runner-cc3dd4-pr-19-spa',
			'blocks-hosting-spa-runner-cc3dd4-pr-91-spa',
			'blocks-hosting-spa-runner-cc3dd4-pr-9',
			'bb-test-runner-k3x9q2-pr-9-1',
			'blocks-test-runner-k3x9q2-pr-9-1',
			'CDKToolkit',
		];
		const r = run(['--pr-stacks', 'blocks-hosting-', '9'], {
			stacks: {
				[LOST]: { statuses: ['DELETE_FAILED'], afterDelete: [['gone']] },
				...Object.fromEntries(others.map((name) => [name, { statuses: ['CREATE_COMPLETE'] }])),
			},
			list: listed(LOST, ...others),
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [LOST]);
		for (const name of others) assert.ok(!r.calls.some((c) => c.includes(name)), `called AWS about ${name}`);
		assert.match(r.out, new RegExp(`::warning title=E2E teardown verify::${LOST} is a stack of PR 9 that no hand-over names`));
	});

	describe('a bucket CloudFormation could not delete', () => {
		const LOGS = 'my-access-logs';
		const NOT_EMPTY = 'Resource handler returned message: "The bucket you tried to delete is not empty (Service: S3, Status Code: 409, Request ID: X)"';
		const failedOn = (why) => ({
			statuses: ['DELETE_FAILED'],
			bucket: LOGS,
			failed: [
				['HostingStorageAccessLogBucket8E0C76F8', 'AWS::S3::Bucket', why, LOGS],
				['ApiPermission', 'AWS::Lambda::Permission', 'concurrent update operation (Status Code: 409)', 'my-permission'],
			],
			afterDelete: [['DELETE_IN_PROGRESS', 'gone']],
		});
		const s3Calls = (calls) => calls.filter((c) => c[0] === 's3api');

		it('is emptied page by page before the delete is re-issued', () => {
			// Long keys: a full page does not fit in one command-line argument.
			const keys = Array.from({ length: 2300 }, (_, i) => `${'k'.repeat(900)}${i}`);
			const r = run([A], { stacks: { [A]: failedOn(NOT_EMPTY) }, buckets: { [LOGS]: keys } });
			assert.equal(r.status, 0, r.out);
			assert.equal(deletes(r.calls).length, 1);
			assert.equal(r.calls.filter((c) => c[1] === 'delete-objects').length, 3);
			assert.ok(s3Calls(r.calls).every((c) => c[c.indexOf('--bucket') + 1] === LOGS));
			assert.match(r.out, /emptied my-access-logs \(2300 objects\)/);
		});

		it('is left alone when it failed for another reason', () => {
			const r = run([A], { stacks: { [A]: failedOn('Access Denied (Service: S3, Status Code: 403)') }, buckets: { [LOGS]: ['a'] } });
			assert.equal(r.status, 1, r.out);
			assert.deepEqual(s3Calls(r.calls), []);
		});

		it('is reported, and the stack fails, when an object cannot be deleted', () => {
			const r = run([A], { stacks: { [A]: failedOn(NOT_EMPTY) }, buckets: { [LOGS]: ['a', 'b', 'c'] }, locked: ['b'] });
			assert.equal(r.status, 1, r.out);
			// One try per re-issued delete, not a loop.
			assert.equal(r.calls.filter((c) => c[1] === 'delete-objects').length, 2);
			assert.match(r.out, /::warning .*could not empty my-access-logs: 1 objects, first b: AccessDenied Access Denied/);
			assert.match(r.out, new RegExp(`::error title=E2E teardown verify::${A}: DELETE_FAILED. Blocked by HostingStorageAccessLogBucket8E0C76F8`));
		});
	});

	it('with --pr-stacks, fails on a PR hosting stack stuck in DELETE_FAILED', () => {
		const LOST = 'blocks-hosting-ssr-nuxt-runner-aa1bb2-pr-9-nuxt';
		const r = run(['--pr-stacks', 'blocks-hosting-', '9'], {
			stacks: { [LOST]: { statuses: ['DELETE_FAILED'], afterDelete: [['DELETE_FAILED'], ['DELETE_FAILED']] } },
			list: listed(LOST),
		});
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, new RegExp(`::error title=E2E teardown verify::${LOST} \\(no hand-over of this run names it: an earlier run left it, or a hand-over never arrived\\): DELETE_FAILED`));
	});

	for (const args of [['--pr-stacks', 'blocks-hosting', '9'], ['--pr-stacks', 'blocks-hosting-', '9x']]) {
		it(`refuses --pr-stacks ${args.slice(1).join(' ')}`, () => {
			const r = run(args);
			assert.equal(r.status, 2, r.out);
			assert.deepEqual(r.calls, []);
		});
	}
	it("with --pr-stacks, refuses a hand-over of another PR or a stack outside the prefix, before any AWS call", () => {
		const otherPr = run(['--pr-stacks', 'blocks-hosting-', '9'], { handover: [`${ID}@pr-91-spa\n`] });
		assert.equal(otherPr.status, 2, otherPr.out);
		assert.match(otherPr.out, /is not a hand-over of PR 9: suffix 'pr-91-spa'/);
		const noSuffix = run(['--pr-stacks', 'blocks-hosting-', '9'], { handover: [`${ID}@\n`] });
		assert.equal(noSuffix.status, 2, noSuffix.out);
		const outside = run(['--pr-stacks', 'blocks-hosting-', '9'], { handover: [`${ID}@pr-9-spa bb-test-${ID}-pr-9-spa\n`] });
		assert.equal(outside.status, 2, outside.out);
		assert.match(outside.out, /names stacks that are not/);
		for (const r of [otherPr, noSuffix, outside]) assert.deepEqual(r.calls, []);
	});
});

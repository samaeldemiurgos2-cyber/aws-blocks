// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for scripts/ci/e2e-teardown.mjs, run against a fake `aws` CLI,
// plus a check that every job of the PR workflows (_pr-workflows.mjs) that
// deploys a stack tears it down in an `if: always()` step (a cancelled job
// never reaches the suite's own test.after destroy).
//
// Run: node --test scripts/ci/e2e-teardown.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { PR_WORKFLOWS } from './_pr-workflows.mjs';

const SCRIPT = fileURLToPath(new URL('./e2e-teardown.mjs', import.meta.url));
const WORKFLOWS = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
const SUITE = new URL('../../test-apps/comprehensive/test/e2e.test.ts', import.meta.url);
const ID = 'runner-k3x9q2';
// The random half of the id: test-apps/comprehensive names its production
// stack with only this (bb-test-prod-<suffix>-<salt>, since #1031).
const SALT = 'k3x9q2';
const CDK_ENTRY = fileURLToPath(new URL('../../test-apps/comprehensive/cdk-blocks/index.cdk.ts', import.meta.url));

// A stand-in for the AWS CLI: serves list-stacks / describe-stacks /
// delete-stack from a JSON state file, logs each call, and applies scripted
// delete-stack failures in order.
const FAKE_AWS = `#!/usr/bin/env node
const fs = require('node:fs');
const statePath = process.env.FAKE_AWS_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_AWS_LOG, JSON.stringify(args) + '\\n');
const name = args[args.indexOf('--stack-name') + 1];
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(254); };
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
switch (args[1]) {
	case 'list-stacks':
		if (state.listError) fail(state.listError);
		if ((state.listErrors || []).length) { const e = state.listErrors.shift(); save(); fail(e); }
		process.stdout.write(JSON.stringify(state.stacks.filter((s) => s.StackStatus !== 'DELETE_COMPLETE')));
		break;
	case 'describe-stacks': {
		const s = state.stacks.find((x) => x.StackName === name && x.StackStatus !== 'DELETE_COMPLETE');
		// Scripted statuses per call, then gone.
		const seq = (state.describeSeq || {})[name];
		if (seq && seq.length) { const st = seq.shift(); save(); process.stdout.write(JSON.stringify(st)); break; }
		if (!s || seq) fail('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ' + name + ' does not exist');
		process.stdout.write(JSON.stringify(s.StackStatus));
		break;
	}
	case 'delete-stack': {
		const errs = (state.deleteErrors || {})[name] || [];
		if (errs.length) { const e = errs.shift(); save(); fail(e); }
		const s = state.stacks.find((x) => x.StackName === name);
		if (s) s.StackStatus = state.statusAfterDelete || 'DELETE_IN_PROGRESS';
		save();
		break;
	}
	default:
		fail('unexpected call: ' + args.join(' '));
}
`;

function run({ id = ID, stacks = [], jobStatus = 'cancelled', budget = '5', suffix = '', keep = '', strict = '', handover = false, ...extra } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'e2e-teardown-'));
	const app = join(dir, 'app');
	mkdirSync(app);
	if (id !== null) {
		mkdirSync(join(app, '.cdk-blocks-sandbox'));
		writeFileSync(join(app, '.cdk-blocks-sandbox', 'sandbox-id.txt'), `${id}\n`);
	}
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	writeFileSync(join(bin, 'aws'), FAKE_AWS);
	chmodSync(join(bin, 'aws'), 0o755);
	const statePath = join(dir, 'state.json');
	const logPath = join(dir, 'calls.log');
	writeFileSync(statePath, JSON.stringify({ stacks, ...extra }));
	writeFileSync(logPath, '');
	const outputPath = join(dir, 'github-output');
	writeFileSync(outputPath, '');
	const handoverPath = join(dir, 'handover.txt');
	const r = spawnSync(process.execPath, [SCRIPT, app], {
		encoding: 'utf8',
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			FAKE_AWS_STATE: statePath,
			FAKE_AWS_LOG: logPath,
			JOB_STATUS: jobStatus,
			BLOCKS_STACK_SUFFIX: suffix,
			BLOCKS_SANDBOX_KEEP: keep,
			E2E_TEARDOWN_STRICT: strict,
			GITHUB_OUTPUT: outputPath,
			E2E_TEARDOWN_BUDGET_SECONDS: budget,
			E2E_TEARDOWN_POLL_MS: '10',
			E2E_TEARDOWN_HANDOVER: handover ? handoverPath : '',
		},
	});
	const calls = readFileSync(logPath, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	const state = JSON.parse(readFileSync(statePath, 'utf8'));
	const output = readFileSync(outputPath, 'utf8');
	const handedOver = existsSync(handoverPath) ? readFileSync(handoverPath, 'utf8') : null;
	return { ...r, out: r.stdout + r.stderr, calls, state, output, handedOver };
}

const deletes = (calls) => calls.filter((c) => c[1] === 'delete-stack').map((c) => c[c.indexOf('--stack-name') + 1]);
const stack = (StackName, StackStatus = 'CREATE_COMPLETE', ParentId = null) => ({ StackName, StackStatus, ParentId });

describe('e2e-teardown.mjs', () => {
	it('does nothing and calls no AWS API when nothing was synthesized', () => {
		const r = run({ id: null });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(r.calls, []);
		assert.match(r.out, /nothing was deployed/);
	});

	it('is a no-op when the suite already destroyed its stack', () => {
		const r = run({
			suffix: 'pr-9-1',
			stacks: [stack(`bb-test-prod-pr-9-1-${SALT}`, 'DELETE_COMPLETE')],
			jobStatus: 'success',
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(
			r.calls.map((c) => c[1]),
			['list-stacks'],
		);
		assert.match(r.out, /nothing left/);
	});

	it("deletes only this checkout's root stacks", () => {
		const r = run({
			suffix: 'pr-9-1',
			stacks: [
				stack(`bb-test-prod-pr-9-1-${SALT}`, 'CREATE_IN_PROGRESS'),
				stack(`bb-test-${ID}-pr-9-1`),
				// Same PR, a newer run: a different id. Must survive.
				stack('bb-test-prod-pr-9-1-zzzzzz', 'CREATE_IN_PROGRESS'),
				stack('bb-test-runner-zzzzzz-pr-9-1', 'CREATE_IN_PROGRESS'),
				// A nested stack of ours: CloudFormation deletes it with its parent.
				stack(`bb-test-${ID}-pr-9-1-Nested-ABC`, 'CREATE_COMPLETE', 'arn:parent'),
				// The id or its salt only as a substring of another token.
				stack(`bb-test-prod-pr-9-1-x${SALT}`),
				stack(`bb-test-prod-pr-9-1-${SALT}0`),
				stack(`bb-test-${ID}0-pr-9-1`),
			],
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls).sort(), [`bb-test-${ID}-pr-9-1`, `bb-test-prod-pr-9-1-${SALT}`].sort());
		assert.match(r.out, /::warning title=E2E teardown::.*bb-test-prod-pr-9-1-k3x9q2/);
	});

	it('leaves a stack that is already being deleted alone', () => {
		const r = run({ stacks: [stack(`bb-test-${ID}-pr-9-1`, 'DELETE_IN_PROGRESS')] });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), []);
		// Hands it over at once: only a passing strict job (E2E_TEARDOWN_STRICT,
		// no KEEP) waits for it to go.
		assert.equal(r.calls.filter((c) => c[1] === 'describe-stacks').length, 1);
	});

	it("doesn't wait for a stack being deleted in a passing job that is not strict, and warns", () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name, 'DELETE_IN_PROGRESS')], jobStatus: 'success', budget: '30' });
		assert.equal(r.status, 0, r.out);
		assert.equal(r.calls.filter((c) => c[1] === 'describe-stacks').length, 1);
		assert.match(r.out, /::warning title=E2E teardown::/);
		assert.equal(r.output, `stacks=${name}\n`);
	});

	it("doesn't wait for a stack being deleted in a passing job that kept it", () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name, 'DELETE_IN_PROGRESS')], jobStatus: 'success', keep: '1', strict: '1', budget: '30' });
		assert.equal(r.status, 0, r.out);
		assert.equal(r.calls.filter((c) => c[1] === 'describe-stacks').length, 1);
		assert.equal(r.output, `stacks=${name}\n`);
	});

	it('retries a delete CloudFormation rejects while an operation is in progress', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const busy = `An error occurred (ValidationError) when calling the DeleteStack operation: Stack:${name} is in UPDATE_ROLLBACK_IN_PROGRESS state and can not be deleted`;
		const r = run({ stacks: [stack(name, 'UPDATE_ROLLBACK_IN_PROGRESS')], deleteErrors: { [name]: [busy, busy] } });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [name, name, name]);
		assert.equal(r.state.stacks[0].StackStatus, 'DELETE_IN_PROGRESS');
	});

	it('retries a throttled delete', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({
			stacks: [stack(name)],
			deleteErrors: { [name]: ['An error occurred (Throttling) when calling the DeleteStack operation: Rate exceeded'] },
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [name, name]);
	});

	it('fails at once, visibly, when the delete is denied', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({
			stacks: [stack(name)],
			deleteErrors: { [name]: ['An error occurred (AccessDenied) when calling the DeleteStack operation: denied'] },
		});
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(deletes(r.calls), [name]);
		assert.match(r.out, /::error title=E2E teardown::.*AccessDenied/);
	});

	it('gives up within its time budget instead of hanging', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const busy = 'An error occurred (ValidationError) when calling the DeleteStack operation: Stack is in UPDATE_IN_PROGRESS state and can not be deleted';
		const started = Date.now();
		const r = run({
			stacks: [stack(name, 'UPDATE_IN_PROGRESS')],
			deleteErrors: { [name]: Array(10_000).fill(busy) },
			budget: '1',
		});
		assert.equal(r.status, 1, r.out);
		assert.ok(Date.now() - started < 15_000);
		assert.match(r.out, /::error title=E2E teardown::.*UPDATE_IN_PROGRESS/);
	});

	it('re-issues the delete of a stack the suite left DELETE_FAILED', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name, 'DELETE_FAILED')], jobStatus: 'failure' });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [name]);
		assert.match(r.out, /::warning title=E2E teardown::.*this failure job left it DELETE_FAILED/);
	});

	it('fails when an accepted delete never starts', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name, 'CREATE_COMPLETE')], statusAfterDelete: 'CREATE_COMPLETE', budget: '1' });
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /::error title=E2E teardown::.*is CREATE_COMPLETE after DeleteStack/);
	});

	it('warns when a stack cancelled mid-create is still finishing its create', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const started = Date.now();
		const r = run({ stacks: [stack(name, 'CREATE_IN_PROGRESS')], statusAfterDelete: 'CREATE_IN_PROGRESS', budget: '30' });
		assert.equal(r.status, 0, r.out);
		// Two polls, not the whole budget.
		assert.ok(Date.now() - started < 15_000);
		assert.deepEqual(deletes(r.calls), [name]);
		assert.match(r.out, /::warning title=E2E teardown::DeleteStack .* accepted; still CREATE_IN_PROGRESS/);
	});

	it('reports a stack that moves to DELETE_FAILED', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name, 'CREATE_FAILED')], statusAfterDelete: 'DELETE_FAILED', budget: '1' });
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /::error title=E2E teardown::.*DELETE_FAILED/);
	});

	it("warns, without failing, when a passing job's suite left its stack", () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name, 'DELETE_FAILED')], jobStatus: 'success' });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [name]);
		assert.match(r.out, /::warning title=E2E teardown::.*tests passed but the suite's own destroy left it DELETE_FAILED/);
	});

	it("fails, after re-issuing the delete, when a passing strict job's suite left its stack", () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name, 'DELETE_FAILED')], jobStatus: 'success', strict: '1' });
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(deletes(r.calls), [name]);
		assert.match(r.out, /::error title=E2E teardown::.*tests passed but the suite's own destroy left it DELETE_FAILED/);
		assert.equal(r.output, `stacks=${name}\n`);
	});

	it("doesn't fail a passing strict job for a stack listed mid-delete that is gone by the time it looks", () => {
		const name = `bb-test-${ID}-pr-9-1`;
		// Still deleting on the first two looks, then gone.
		const r = run({ stacks: [stack(name, 'DELETE_IN_PROGRESS')], describeSeq: { [name]: ['DELETE_IN_PROGRESS', 'DELETE_IN_PROGRESS'] }, jobStatus: 'success', strict: '1' });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), []);
		assert.doesNotMatch(r.out, /::(error|warning)/);
		assert.match(r.out, /is gone now/);
		assert.equal(r.output, '');
	});

	it("fails a passing strict job for a stack still being deleted when the budget runs out, without a new delete", () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name, 'DELETE_IN_PROGRESS')], jobStatus: 'success', budget: '1', strict: '1' });
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(deletes(r.calls), []);
		assert.match(r.out, new RegExp(`::error title=E2E teardown::${name} is still being deleted: the tests passed`));
		assert.equal(r.output, `stacks=${name}\n`);
	});

	it('retries a throttled ListStacks', () => {
		const r = run({ listErrors: ['An error occurred (Throttling) when calling the ListStacks operation: Rate exceeded'] });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(
			r.calls.map((c) => c[1]),
			['list-stacks', 'list-stacks'],
		);
	});

	it('does not retry a denied delete because the stack name looks like a 5xx', () => {
		const name = `bb-test-${ID}-pr-503-1`;
		const r = run({
			stacks: [stack(name)],
			deleteErrors: { [name]: [`An error occurred (AccessDenied) when calling the DeleteStack operation: not authorized on ${name}`] },
		});
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(deletes(r.calls), [name]);
	});

	it('fails when it cannot list the stacks', () => {
		const r = run({ listError: 'An error occurred (ExpiredToken) when calling the ListStacks operation' });
		assert.equal(r.status, 1, r.out);
		assert.match(r.out, /::error title=E2E teardown::.*ExpiredToken/);
	});

	it('refuses an id that could match other runs', () => {
		const r = run({ id: 'ab', stacks: [stack('bb-test-ab-pr-9-1')] });
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(r.calls, []);
		assert.match(r.out, /::error title=E2E teardown::Unexpected sandbox id 'ab'/);
	});

	it("deletes only stacks that also carry this run's BLOCKS_STACK_SUFFIX", () => {
		const r = run({
			suffix: 'pr-9-1',
			stacks: [
				stack(`bb-test-${ID}-pr-9-1`),
				stack(`bb-test-prod-pr-9-1-${SALT}`),
				// The same id or salt under another PR or attempt (a bad id file).
				stack(`bb-test-${ID}-pr-9-2`),
				stack(`bb-test-prod-pr-19-1-${SALT}`),
				stack(`bb-test-prod-pr-9-2-${SALT}`),
				stack(`bb-test-${ID}-pr-9-10`),
				stack(`bb-test-${ID}-xpr-9-1`),
			],
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls).sort(), [`bb-test-${ID}-pr-9-1`, `bb-test-prod-pr-9-1-${SALT}`].sort());
	});

	it('matches a stack by the salt only right after the suffix', () => {
		// No BLOCKS_STACK_SUFFIX: only the whole id matches.
		const r = run({
			stacks: [
				stack(`bb-test-prod-pr-9-1-${SALT}`),
				stack(`bb-test-${ID}-pr-9-1`),
				stack('bb-test-runner-zzzzzz-pr-9-1'),
				stack(`bb-test-${ID}0-pr-9-1`),
				stack(`bb-test-prod-pr-9-1-x${ID}`),
			],
		});
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [`bb-test-${ID}-pr-9-1`]);
		// A salt that is also a token of the suffix (a six-digit PR number) must
		// not select every stack of the attempt.
		const digits = run({
			id: 'runner-123456',
			suffix: 'pr-123456-1',
			stacks: [stack('bb-test-runner-zzzzzz-pr-123456-1'), stack('bb-test-prod-pr-123456-1-123456')],
		});
		assert.equal(digits.status, 0, digits.out);
		assert.deepEqual(deletes(digits.calls), ['bb-test-prod-pr-123456-1-123456']);
	});

	it('finds the stacks under the names the comprehensive app gives them', () => {
		// Build both names from index.cdk.ts itself, so renaming a stack there
		// breaks this test instead of leaking the stack.
		const src = readFileSync(CDK_ENTRY, 'utf8');
		const saltExpr = src.match(/^const salt = (.+);$/m)?.[1];
		const names = src.match(/^const stackName = sandboxMode\n\s*\? `(.+)`\n\s*: `(.+)`;$/m);
		assert.ok(saltExpr && names, 'index.cdk.ts: salt and stackName definitions not found');
		const salt = new Function('id', `return ${saltExpr};`)(ID);
		const build = (tpl) => new Function('id', 'suffix', 'salt', `return \`${tpl}\`;`)(ID, 'pr-9-1', salt);
		const [sandbox, production] = [build(names[1]), build(names[2])];
		assert.equal(production, `bb-test-prod-pr-9-1-${SALT}`);
		for (const name of [sandbox, production]) {
			const r = run({ suffix: 'pr-9-1', stacks: [stack(name)], jobStatus: 'cancelled' });
			assert.equal(r.status, 0, r.out);
			assert.deepEqual(deletes(r.calls), [name]);
		}
	});

	it('refuses a BLOCKS_STACK_SUFFIX that is not a plain token', () => {
		const r = run({ suffix: 'pr-.*', stacks: [stack(`bb-test-${ID}-pr-9-1`)] });
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(r.calls, []);
		assert.match(r.out, /::error title=E2E teardown::Unexpected BLOCKS_STACK_SUFFIX 'pr-\.\*'/);
	});

	it('deletes a stack the suite kept (BLOCKS_SANDBOX_KEEP) without a warning, and outputs it, even when strict', () => {
		const name = `bb-test-${ID}-pr-9-1`;
		const r = run({ stacks: [stack(name)], jobStatus: 'success', keep: '1', strict: '1' });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [name]);
		assert.doesNotMatch(r.out, /::warning/);
		assert.match(r.out, /E2E Teardown Verify waits for the delete/);
		assert.equal(r.output, `stacks=${name}\n`);
	});

	it('hands the kept production stack, named with the salt only, to E2E Teardown Verify', () => {
		// E2E Production's shape: KEEP, the job's suffix, bb-test-prod-<suffix>-<salt>.
		const name = `bb-test-prod-pr-9-1-${SALT}`;
		const r = run({ suffix: 'pr-9-1', stacks: [stack(name)], jobStatus: 'success', keep: '1' });
		assert.equal(r.status, 0, r.out);
		assert.deepEqual(deletes(r.calls), [name]);
		assert.equal(r.output, `stacks=${name}\n`);
	});

	it('outputs every stack that is not gone, including one it failed on, for E2E Teardown Verify', () => {
		const [denied, deleting, quick] = [`bb-test-${ID}-pr-9-1`, `bb-test-prod-pr-9-1-${SALT}`, `bb-test-${ID}-pr-9-1-vpc-ref`];
		const r = run({
			suffix: 'pr-9-1',
			stacks: [stack(denied), stack(deleting, 'DELETE_IN_PROGRESS'), stack(quick)],
			deleteErrors: { [denied]: ['An error occurred (AccessDenied) when calling the DeleteStack operation: denied'] },
			// The delete of `quick` finishes before the first poll.
			statusAfterDelete: 'DELETE_COMPLETE',
			keep: '1',
		});
		assert.equal(r.status, 1, r.out);
		// One line per stack handed over, written as it goes (a step cut off by its
		// timeout keeps what it got to); GitHub keeps the last.
		assert.deepEqual(r.output.trim().split('\n'), [`stacks=${denied}`, `stacks=${denied} ${deleting}`]);
	});

	it('outputs no stack when nothing is left', () => {
		const r = run({ stacks: [], jobStatus: 'cancelled', keep: '1' });
		assert.equal(r.status, 0, r.out);
		assert.doesNotMatch(r.output, /stacks=\S/);
	});

	it('fails when a passing suite kept its stack but no stack matches', () => {
		// E2E Production's suite always leaves its stack: a miss means the names drifted.
		const r = run({ suffix: 'pr-9-1', stacks: [stack('bb-test-prod-default-k3x9q2')], jobStatus: 'success', keep: '1' });
		assert.equal(r.status, 1, r.out);
		assert.deepEqual(deletes(r.calls), []);
		assert.match(r.out, /::error title=E2E teardown::The suite kept its stack, but no stack has id runner-k3x9q2 and suffix pr-9-1 \(or pr-9-1-k3x9q2 /);
	});
	describe('E2E_TEARDOWN_HANDOVER', () => {
		const SPA = `blocks-hosting-spa-${ID}-pr-9-spa`;

		it('writes the checkout and the stacks it is deleting', () => {
			const r = run({ suffix: 'pr-9-spa', stacks: [stack(SPA)], jobStatus: 'success', keep: '1', handover: true });
			assert.equal(r.status, 0, r.out);
			assert.equal(r.handedOver, `${ID}@pr-9-spa ${SPA}\n`);
		});

		it('writes the checkout alone when nothing is left, so Verify still lists for it', () => {
			const r = run({ suffix: 'pr-9-spa', stacks: [], jobStatus: 'failure', keep: '1', handover: true });
			assert.equal(r.status, 0, r.out);
			assert.equal(r.handedOver, `${ID}@pr-9-spa\n`);
		});

		it('writes the checkout before any AWS call, so a listing that fails still hands it over', () => {
			const r = run({ suffix: 'pr-9-spa', listError: 'An error occurred (AccessDenied) when calling the ListStacks operation', handover: true });
			assert.equal(r.status, 1, r.out);
			assert.equal(r.handedOver, `${ID}@pr-9-spa\n`);
		});

		it('hands over a stack whose delete was refused', () => {
			const r = run({
				suffix: 'pr-9-spa',
				stacks: [stack(SPA)],
				deleteErrors: { [SPA]: ['An error occurred (AccessDenied) when calling the DeleteStack operation'] },
				handover: true,
			});
			assert.equal(r.status, 1, r.out);
			assert.equal(r.handedOver, `${ID}@pr-9-spa ${SPA}\n`);
		});

		it('writes nothing for an id it refuses', () => {
			const r = run({ id: 'abc', suffix: 'pr-9-spa', handover: true });
			assert.equal(r.status, 1, r.out);
			assert.equal(r.handedOver, null);
		});

		it('writes no file when not asked to', () => {
			const r = run({ suffix: 'pr-9-spa', stacks: [stack(SPA)] });
			assert.equal(r.handedOver, null);
		});
	});
});

describe('PR workflows', () => {
	const files = PR_WORKFLOWS.map((file) => {
		const yml = readFileSync(join(WORKFLOWS, file), 'utf8');
		const jobsYml = yml.slice(yml.indexOf('\njobs:\n'));
		// Each top-level job, from its `  id:` line to the next one.
		const jobs = Object.fromEntries(
			jobsYml
				.split(/^(?= {2}[a-z][\w-]*:$)/m)
				.slice(1)
				.map((block) => [block.slice(2, block.indexOf(':')), block]),
		);
		// The lines before `jobs:` (name, on, env, ...).
		return { file, head: yml.slice(0, yml.indexOf('\njobs:\n')), jobs, parsed: parse(yml).jobs };
	});
	// Every job of every file, with its file: some jobs are in more than one.
	const all = files.flatMap(({ file, jobs }) => Object.entries(jobs).map(([id, block]) => ({ file, id, block })));
	const stepsOf = (job) =>
		job
			.slice(job.indexOf('\n    steps:\n'))
			.split(/^(?= {6}- )/m)
			.slice(1);
	// A job's lines before its steps (env, outputs, if, ...).
	const headOf = (job) => job.slice(0, job.indexOf('\n    steps:\n'));
	const ifOf = (step) => step.match(/^ {6}[- ] if: (.*)$/m)?.[1] ?? '';
	const CREDENTIALS = 'uses: ./.github/actions/e2e-aws-credentials';

	// Jobs that hold AWS credentials but deploy no stack of their own.
	const NO_STACK = {
		'e2e-supabase': 'reads a secret; the database is external',
		'e2e-sandbox-vpc': 'deploys only the persistent shared VPC, which must survive; its suite is a skip today',
		'teardown-verify': 'deploys nothing; waits for the deletes the E2E jobs started',
		'teardown-verify-hosting': 'deploys nothing; waits for the deletes the E2E Hosting legs started',
	};

	it('lists only real jobs as stack-free', () => {
		for (const id of Object.keys(NO_STACK)) {
			const copies = all.filter((job) => job.id === id);
			assert.ok(copies.length > 0, `${id} is not an AWS job any more`);
			for (const { file, block } of copies)
				assert.ok(block.includes(CREDENTIALS), `${file} ${id} is not an AWS job any more`);
		}
	});

	// The jobs that deploy, by id.
	const deployers = all.filter(({ id, block }) => block.includes(CREDENTIALS) && !(id in NO_STACK));
	const jobs = Object.fromEntries(deployers.map(({ id, block }) => [id, block]));
	const deploying = Object.keys(jobs);

	it('finds the deploying jobs', () => {
		assert.equal(deploying.length, deployers.length, 'two PR workflows have a deploying job with the same id');
		assert.ok(deploying.includes('e2e-sandbox'));
		assert.ok(deploying.includes('e2e-production'));
	});

	// What a last always() step may run to tear a job's stacks down.
	const TEARDOWN = /scripts\/ci\/e2e-teardown\.mjs|test\/sandbox-destroy\.ts|scripts\/sandbox-destroy\.ts|scripts\/destroy\.ts/;

	// The step after the teardown that uploads its hand-over (E2E Hosting).
	const isHandoverUpload = (step) =>
		ifOf(step) === "always() && steps.teardown.outcome != 'skipped'" && step.includes('uses: actions/upload-artifact@');

	for (const id of deploying) {
		it(`${id} ends with an always() step that tears its stacks down`, () => {
			const steps = stepsOf(jobs[id]);
			while (steps.length > 1 && isHandoverUpload(steps.at(-1))) steps.pop();
			const last = steps.at(-1);
			assert.match(ifOf(last), /^always\(\)/, `${id}: the last step must run with if: always()`);
			// The command, without comments, and a failure it can't hide.
			const command = last
				.slice(last.search(/^ {8}run: /m))
				.split('\n')
				.map((l) => l.replace(/(^|\s)#.*$/, ''))
				.join('\n');
			assert.match(command, TEARDOWN, `${id}: the last step must run a teardown`);
			assert.doesNotMatch(last, /continue-on-error/, `${id}: the teardown must not hide its failure`);
			const creds = steps.findIndex((s) => s.includes(CREDENTIALS));
			assert.ok(creds >= 0 && creds < steps.length - 1, `${id}: the teardown must come after the credentials step`);
		});
	}

	// The jobs whose suite keeps its stacks and whose teardown doesn't wait for
	// the delete. Not E2E Sandbox: it is the required job that runs the
	// product's destroySandbox() (the comprehensive suite's test.after), so it
	// must keep running it. Not E2E Compute Smoke: ending it once the delete has
	// started would release its concurrency group while the stack's endpoints
	// are still in the shared compute VPC.
	// E2E Hosting is not a required check, and E2E Teardown Verify (hosting)
	// waits for its deletes.
	const KEEPING = ['e2e-production', 'e2e-hosting'];
	// The jobs whose teardown hands the stacks it is deleting to E2E Teardown
	// Verify through a job output, which must wait for each of them. E2E
	// Hosting is a matrix, whose outputs keep only one leg's: it hands over an
	// artifact per leg instead, to E2E Teardown Verify (hosting).
	const ASYNC = ['e2e-sandbox', 'e2e-compute-smoke', 'e2e-production'];
	const teardownStep = (id) => stepsOf(jobs[id]).find((st) => /run: node scripts\/ci\/e2e-teardown\.mjs /.test(st));

	it('finds every job that leaves its delete to E2E Teardown Verify', () => {
		const keeping = deploying.filter((id) => /^ {6}BLOCKS_SANDBOX_KEEP: '1'$/m.test(jobs[id]) && teardownStep(id));
		assert.deepEqual(keeping.sort(), [...KEEPING].sort());
	});

	for (const id of KEEPING) {
		it(`${id} keeps its stacks`, () => {
			const head = headOf(jobs[id]);
			assert.match(head, /^ {4}env:\n(?: {6}.*\n)*? {6}BLOCKS_SANDBOX_KEEP: '1'$/m, `${id}: set BLOCKS_SANDBOX_KEEP in the job env`);
			// The teardown finds the salt-only production name only with the suffix.
			assert.match(head, /^ {4}env:\n(?: {6}.*\n)*? {6}BLOCKS_STACK_SUFFIX: pr-\$\{\{/m, `${id}: set BLOCKS_STACK_SUFFIX in the job env`);
		});
	}

	for (const id of ASYNC) {
		it(`${id} hands the teardown's stacks to E2E Teardown Verify`, () => {
			const head = headOf(jobs[id]);
			assert.match(head, /^ {4}outputs:\n {6}teardown-stacks: \$\{\{ steps\.teardown\.outputs\.stacks \}\}$/m);
			assert.match(teardownStep(id), /^ {8}id: teardown$/m);
		});
	}

	it('e2e-compute-smoke waits for its own delete: no KEEP anywhere in the job', () => {
		// KEEP would end the job, and free its concurrency group, while the
		// stack's endpoints are still in the shared compute test VPC.
		assert.match(jobs['e2e-compute-smoke'], /^ {6}group: blocks-test-compute-/m);
		assert.doesNotMatch(jobs['e2e-compute-smoke'], /^[^#\n]*BLOCKS_SANDBOX_KEEP/m);
	});

	it("e2e-sandbox runs the suite's destroySandbox() in-job and fails when it fails", () => {
		// Anywhere in the job (job env, step env, a shell export), not just the job
		// env, nor in the workflow env or the npm scripts the job runs.
		const keep = /^[^#\n]*BLOCKS_SANDBOX_KEEP/m;
		assert.doesNotMatch(jobs['e2e-sandbox'], keep, 'e2e-sandbox must not keep its stack');
		for (const { file, head } of files)
			assert.doesNotMatch(head, keep, `${file}: the workflow env must not keep stacks`);
		const scripts = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')).scripts;
		assert.doesNotMatch(scripts('../../package.json')['test:e2e:sandbox'], /BLOCKS_SANDBOX_KEEP/);
		const app = scripts('../../test-apps/comprehensive/package.json');
		for (const s of ['test:e2e:sandbox', 'test:sandbox']) assert.doesNotMatch(app[s], /BLOCKS_SANDBOX_KEEP/, s);
		assert.ok(stepsOf(jobs['e2e-sandbox']).some((st) => /^ {8}run: npm run test:e2e:sandbox$/m.test(st)));
		// A stack the destroy left after the tests passed fails the job; only here.
		assert.match(teardownStep('e2e-sandbox'), /^ {10}E2E_TEARDOWN_STRICT: '1'$/m);
		// E2E Hosting sets it only on the leg that runs the product destroy in-job.
		const hostingStrict = "          E2E_TEARDOWN_STRICT: ${{ matrix.product-destroy && '1' || '' }}\n";
		for (const id of deploying.filter((d) => d !== 'e2e-sandbox')) {
			assert.doesNotMatch(jobs[id].replace(id === 'e2e-hosting' ? hostingStrict : '\0', ''), /^(?!\s*#).*E2E_TEARDOWN_STRICT/m, id);
		}
		for (const { file, head } of files)
			assert.doesNotMatch(head, /E2E_TEARDOWN_STRICT/, `${file}: not for every job`);
		// The suite destroys in test.after unless KEEP is set; run directly, a
		// throwing after() hook exits 0, so the suite sets the exit code itself.
		const suite = readFileSync(SUITE, 'utf8');
		const after = suite.slice(suite.indexOf('test.after('));
		assert.match(after, /ENV === 'sandbox'\s*\?\s*'test\/sandbox-destroy\.ts'/);
		assert.match(after, /catch \(e\) \{\n(?:[^\n]*\n)*?\s*process\.exitCode = 1;\n\s*\}\n/);
		assert.match(readFileSync(new URL('sandbox-destroy.ts', SUITE), 'utf8'), /await destroySandbox\(/);
	});

	// A job's `needs` reach only the jobs of its own workflow, so each workflow
	// with a job in ASYNC has its own E2E Teardown Verify.
	it('runs E2E Teardown Verify in the workflow of every job that leaves its delete to it', () => {
		for (const id of ASYNC) {
			const home = files.find(({ jobs: own }) => id in own);
			assert.ok(home, `${id} is in no PR workflow`);
			assert.ok('teardown-verify' in home.jobs, `${home.file} has ${id} but no teardown-verify`);
		}
	});

	it('keeps E2E Teardown Verify off the merge path: no job needs it', () => {
		for (const { file, parsed } of files) {
			for (const [id, job] of Object.entries(parsed)) {
				for (const verify of ['teardown-verify', 'teardown-verify-hosting'])
					assert.ok(![job.needs ?? []].flat().includes(verify), `${file} ${id} needs ${verify}`);
			}
		}
	});

	for (const { file, jobs: own } of files.filter(({ jobs: own }) => 'teardown-verify' in own)) {
		describe(`teardown-verify (${file})`, () => {
			const job = own['teardown-verify'];
			const steps = stepsOf(job);
			const waitsFor = ASYNC.filter((id) => id in own);

			it('waits for the stacks of every job in its workflow that leaves its delete to it', () => {
				assert.ok(waitsFor.length > 0, `no job in ${file} leaves its delete to it`);
				const needs = job.match(/^ {4}needs: \[(.*)\]$/m)[1].split(/,\s*/);
				for (const id of ['detect-changes', ...waitsFor]) assert.ok(needs.includes(id), `needs ${id}`);
				const wait = steps.at(-1);
				assert.match(wait, /run: node scripts\/ci\/e2e-stack-wait\.mjs \$STACKS\n/);
				for (const id of waitsFor) {
					assert.ok(wait.includes(`\${{ needs.${id}.outputs.teardown-stacks }}`), `passes ${id}'s stacks`);
					assert.ok(job.includes(`needs.${id}.outputs.teardown-stacks != ''`), `runs when ${id} left stacks`);
				}
			});

			it('runs unless the run is cancelled, only for same-repo PRs and the merge queue, in the e2e environment', () => {
				const cond = job.match(/^ {4}if: >-\n((?: {6}.*\n)+)/m)[1].replace(/\s+/g, ' ').trim();
				assert.ok(
					cond.startsWith(
						"!cancelled() && (github.event_name == 'merge_group' || github.event.pull_request.head.repo.full_name == github.repository) && (",
					),
					cond,
				);
				assert.match(job, /^ {4}environment: e2e$/m);
				assert.match(job, /^ {4}permissions:\n {6}contents: read\n {6}id-token: write {2}# .*\n/m);
				assert.ok(steps.some((st) => st.includes(CREDENTIALS)));
			});

			it('passes stack names through env, never into the shell text', () => {
				for (const st of steps) {
					const run = st.match(/^ {8}run: (.*)$/m)?.[1] ?? '';
					assert.doesNotMatch(run, /\$\{\{/);
				}
			});
		});
	}

	for (const id of ['e2e-sandbox', 'e2e-production']) {
		it(`${id} refreshes credentials for the teardown, skips it when nothing was synthesized, and bounds it`, () => {
			const steps = stepsOf(jobs[id]);
			const [teardown, refresh] = [steps.at(-1), steps.at(-2)];
			assert.match(teardown, /run: node scripts\/ci\/e2e-teardown\.mjs test-apps\/comprehensive\n/);
			const guard = "always() && hashFiles('test-apps/comprehensive/.cdk-blocks-sandbox/sandbox-id.txt') != ''";
			assert.equal(ifOf(teardown), guard);
			assert.ok(refresh.includes(CREDENTIALS), `${id}: the teardown must follow a credentials step`);
			const withOf = (step) => step.slice(step.indexOf('        with:\n')).trim();
			const deploy = steps.slice(0, -2).find((s) => s.includes(CREDENTIALS));
			assert.ok(deploy, `${id}: no deploy credentials step before the teardown`);
			assert.equal(withOf(refresh), withOf(deploy), `${id}: the teardown must assume the same account as the deploy`);
			assert.equal(ifOf(refresh), guard);
			assert.match(teardown, /JOB_STATUS: \$\{\{ job\.status \}\}/);
			// GitHub force-stops a cancelled job 5 minutes after the cancel; both
			// steps together must end before that.
			const minutes = (step) => Number(step.match(/timeout-minutes: (\d+)/)?.[1]);
			assert.ok(minutes(refresh) >= 1 && minutes(teardown) >= 1, `${id}: both steps need timeout-minutes`);
			assert.ok(minutes(refresh) + minutes(teardown) <= 4, `${id}: the steps may take at most 4 minutes together`);
		});
	}
	// E2E Hosting and its Verify live in pr-e2e-hosting.yml.
	const hostingFile = files.find(({ file }) => file === 'pr-e2e-hosting.yml');
	const yml = readFileSync(join(WORKFLOWS, hostingFile.file), 'utf8');

	describe('e2e-hosting', () => {
		const job = jobs['e2e-hosting'];
		const steps = stepsOf(job);
		const teardown = teardownStep('e2e-hosting');
		const at = steps.indexOf(teardown);

		// One leg (nextjs) keeps the product's destroySandbox() in-job, so a
		// hosting stack still goes through the product destroy on every run: its
		// app builds Hosting in sandbox mode (CloudFront door, SSR REST API), and
		// Next.js has the framework-specific build-reuse marker. The other legs
		// only start the delete.
		const destroyStep = steps.find((st) => /test\/sandbox-destroy\.ts/.test(st));
		const legs = parse(yml).jobs['e2e-hosting'].strategy.matrix.include;

		it('runs the product destroy in-job on the nextjs leg only, whose app builds Hosting in sandbox mode', () => {
			const destroying = legs.filter((leg) => leg['product-destroy'] !== undefined);
			assert.deepEqual(destroying.map((leg) => [leg.framework, leg['product-destroy']]), [['nextjs', true]]);
			const [leg] = destroying;
			assert.equal(leg['compute-type'] ?? 'lambda', 'lambda');
			const entry = readFileSync(new URL(`../../${leg['app-dir']}/cdk-blocks/index.cdk.ts`, import.meta.url), 'utf8');
			assert.match(entry, /^new Hosting\(blocksStack, 'Hosting', \{$/m, 'Hosting is built in every mode, sandbox included');
			const app = readFileSync(new URL(`../../${leg['app-dir']}/test/sandbox-destroy.ts`, import.meta.url), 'utf8');
			// A plain top-level await: nothing in the wrapper may hide a failed destroy.
			const code = app.replace(/^\s*\/\/.*$/gm, '');
			assert.match(code, /^await destroySandbox\(backendPath\);$/m);
			assert.doesNotMatch(code, /catch|exitCode|process\.exit|process\.on\(/);
			assert.equal(steps.filter((st) => /test\/sandbox-destroy\.ts/.test(st)).length, 1);
			assert.doesNotMatch(job, /e2e-cleanup\.mjs/);
		});

		it('fails the leg when the product destroy fails or leaves its stack, and still tears down after it', () => {
			assert.equal(ifOf(destroyStep), "matrix.product-destroy && !cancelled() && steps.e2e.outcome != 'skipped'");
			assert.match(destroyStep, /^ {8}timeout-minutes: \d+$/m);
			assert.match(destroyStep, /^ {10}APP_DIR: \$\{\{ matrix\.app-dir \}\}$/m);
			// The whole script, and the default shell (bash -e): nothing may
			// swallow the destroy's exit code.
			const parsed = parse(yml).jobs['e2e-hosting'].steps.find((st) => st.name === 'Destroy sandbox');
			assert.equal(parsed.run, 'cd "$APP_DIR"\nnpx tsx test/sandbox-destroy.ts cdk-blocks/index.cdk.ts\n');
			assert.equal(parsed.shell, undefined);
			assert.equal(parsed['continue-on-error'], undefined);
			assert.deepEqual(parsed.env, { APP_DIR: '${{ matrix.app-dir }}' });
			// Nor a default shell for the job or workflow (it would wrap the teardown too).
			const wf = parse(yml);
			assert.equal(wf.defaults?.run?.shell, undefined, 'workflow defaults.run.shell');
			assert.equal(wf.jobs['e2e-hosting'].defaults?.run?.shell, undefined, 'job defaults.run.shell');
			// Long enough for the product destroy's worst case (about 30 min), and
			// the job (a number: install-playwright.test.mjs bounds its step by it)
			// leaves 30 min for setup and the suite before it, plus the tail.
			assert.ok(parsed['timeout-minutes'] >= 30, `destroy timeout ${parsed['timeout-minutes']}`);
			const jobTimeout = wf.jobs['e2e-hosting']['timeout-minutes'];
			assert.equal(typeof jobTimeout, 'number');
			assert.ok(jobTimeout >= parsed['timeout-minutes'] + 4 + 30, 'job timeout');
			assert.equal(wf.jobs['e2e-hosting']['continue-on-error'], undefined, 'a failed leg must fail the run (do not set continue-on-error)');
			assert.doesNotMatch(destroyStep, /continue-on-error/);
			assert.ok(steps.indexOf(destroyStep) < at - 1, 'the destroy runs before the teardown tail');
			// No stack left after an in-job destroy is no drift; one left after it
			// passed is a failed product destroy (strict), not a warning.
			assert.match(teardown, /^ {10}BLOCKS_SANDBOX_KEEP: \$\{\{ !matrix\.product-destroy && '1' \|\| '' \}\}$/m);
			assert.match(teardown, /^ {10}E2E_TEARDOWN_STRICT: \$\{\{ matrix\.product-destroy && '1' \|\| '' \}\}$/m);
			assert.match(teardown, /^ {10}APP_DIR: \$\{\{ matrix\.app-dir \}\}$/m);
		});

		it('refreshes the credentials of the deploy account, bounds the tail within the cancel window, and hands over', () => {
			const guard = "always() && hashFiles(format('{0}/.cdk-blocks-sandbox/sandbox-id.txt', matrix.app-dir)) != ''";
			const refresh = steps[at - 1];
			const upload = steps[at + 1];
			assert.equal(ifOf(teardown), guard);
			assert.equal(ifOf(refresh), guard);
			assert.ok(refresh.includes(CREDENTIALS));
			assert.match(refresh, /^ {10}index: \$\{\{ steps\.e2e-slot\.outputs\.index \}\}$/m);
			// The deploy's account: the same action and inputs as the deploy's credentials step.
			const parsedSteps = parse(yml).jobs['e2e-hosting'].steps;
			const creds = parsedSteps.filter((st) => st.uses === './.github/actions/e2e-aws-credentials');
			assert.equal(creds.length, 2, 'the deploy and the teardown credentials, nothing else');
			assert.equal(creds[1].name, 'Configure AWS credentials for teardown');
			assert.deepEqual(creds[1].with, creds[0].with, 'the teardown must assume the same account as the deploy');
			const upl = parsedSteps.find((st) => st.name === 'Upload the teardown hand-over');
			assert.equal(upl.with['if-no-files-found'], 'error');
			assert.match(teardown, /^ {8}id: teardown$/m);
			assert.match(teardown, /JOB_STATUS: \$\{\{ job\.status \}\}/);
			const file = 'hosting-teardown-${{ steps.e2e-slot.outputs.index }}-${{ matrix.framework }}-${{ github.run_attempt }}.txt';
			assert.ok(teardown.includes(`          E2E_TEARDOWN_HANDOVER: \${{ runner.temp }}/teardown-handover/${file}\n`), 'unique per leg and attempt');
			assert.ok(isHandoverUpload(upload), 'the hand-over upload follows the teardown');
			assert.equal(at + 2, steps.length, 'nothing after the hand-over upload');
			assert.match(upload, /^ {10}name: hosting-teardown-\$\{\{ steps\.e2e-slot\.outputs\.index \}\}-\$\{\{ matrix\.framework \}\}-\$\{\{ github\.run_attempt \}\}$/m);
			assert.match(upload, /^ {10}path: \$\{\{ runner\.temp \}\}\/teardown-handover\/$/m);
			const minutes = (step) => Number(step.match(/timeout-minutes: (\d+)/)?.[1]);
			// Nothing else runs after a cancel: it would eat the 5-minute window
			// (the 4-minute tail leaves the 5th for the actions' post steps). A
			// `!cancelled()` only keeps a step out when it is an && term.
			const runsAfterCancel = (cond) => {
				const c = String(cond ?? '').replace(/\s+/g, '');
				if (!/(always|cancelled|failure)\(\)/i.test(c)) return false;
				return c.includes('||') || /(^|[^!])(always|cancelled|failure)\(\)/i.test(c);
			};
			const parsedAll = parse(yml).jobs['e2e-hosting'].steps;
			const after = parsedAll.filter((st) => runsAfterCancel(st.if)).map((st) => st.name);
			assert.deepEqual(after, ['Configure AWS credentials for teardown', 'Tear down leftover stacks', 'Upload the teardown hand-over']);
			for (const cond of ['Always() && x', 'x && always()', '!cancelled() || x', "${{ !cancelled() || steps.e2e.outcome == 'failure' }}", 'failure()', 'cancelled()']) {
				assert.ok(runsAfterCancel(cond), cond);
			}
			for (const cond of ['!cancelled() && x', '! cancelled() && x', "${{ !cancelled() && matrix.front-door }}", 'matrix.front-door', undefined]) {
				assert.ok(!runsAfterCancel(cond), String(cond));
			}
			const tail = [refresh, teardown, upload];
			assert.ok(tail.every((st) => minutes(st) >= 1), 'every tail step needs timeout-minutes');
			assert.ok(tail.reduce((n, st) => n + minutes(st), 0) <= 4, 'the tail may take at most 4 minutes');
		});

		// E2E Teardown Verify (hosting) --pr-stacks finds a leg's stack by this
		// prefix and the suffix last, even without a hand-over.
		it('names every leg\'s sandbox stack blocks-hosting-...-<suffix>', () => {
			const dirs = [...new Set([...job.matchAll(/^ {12}app-dir: (test-apps\/[\w-]+)$/gm)].map((m) => m[1]))];
			assert.ok(dirs.length >= 7, dirs.join(' '));
			for (const dir of dirs) {
				const entry = readFileSync(new URL(`../../${dir}/cdk-blocks/index.cdk.ts`, import.meta.url), 'utf8');
				assert.match(entry, /\? `blocks-hosting-[\w-]*\$\{getSandboxId\(projectRoot\)\}\$\{suffix \? `-\$\{suffix\}` : ''\}`/, dir);
			}
			assert.match(headOf(job), /^ {6}BLOCKS_STACK_SUFFIX: pr-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}-\$\{\{ matrix\.framework \}\}$/m);
		});

		it('logs the account load right before the suite deploys', () => {
			const suite = steps.findIndex((st) => /^ {8}id: e2e$/m.test(st));
			assert.match(steps[suite - 1], /run: node scripts\/ci\/e2e-account-load\.mjs "\$LEG"\n/);
			assert.doesNotMatch(steps[suite - 1], /continue-on-error/, 'the script itself never fails');
		});
	});

	describe('teardown-verify-hosting', () => {
		const job = hostingFile.jobs['teardown-verify-hosting'];
		const steps = stepsOf(job);

		it('has a leg for every E2E account index', () => {
			const action = readFileSync(new URL('../../.github/actions/e2e-slot/action.yml', import.meta.url), 'utf8');
			const accounts = Number(action.match(/^ {8}E2E_ACCOUNTS: '(\d+)'$/m)[1]);
			const index = job.match(/^ {8}index: \[(.*)\]$/m)[1].split(/,\s*/).map(Number);
			assert.deepEqual(index, [...Array(accounts).keys()]);
			assert.match(job, /^ {6}fail-fast: false$/m);
		});

		it('waits for every hosting leg, unless the run is cancelled, only for same-repo PRs and the merge queue, in the e2e environment', () => {
			assert.equal(job.match(/^ {4}needs: \[(.*)\]$/m)[1], 'e2e-hosting');
			const cond = job.match(/^ {4}if: >-\n((?: {6}.*\n)+)/m)[1].replace(/\s+/g, ' ').trim();
			assert.equal(
				cond,
				"!cancelled() && (github.event_name == 'merge_group' || github.event.pull_request.head.repo.full_name == github.repository) && needs.e2e-hosting.result != 'skipped'",
			);
			assert.match(job, /^ {4}environment: e2e$/m);
			assert.match(job, /^ {4}permissions:\n {6}contents: read\n {6}id-token: write {2}# .*\n/m);
		});

		it("reads every leg's hand-over and waits in the leg's own account", () => {
			assert.match(steps[0], /uses: actions\/download-artifact@[0-9a-f]{40} # /);
			assert.match(steps[0], /^ {10}pattern: hosting-teardown-\*$/m);
			// One artifact would download flat anyway; every file must land in one place.
			assert.match(steps[0], /^ {10}merge-multiple: true$/m);
			const creds = steps.find((st) => st.includes(CREDENTIALS));
			assert.match(creds, /^ {10}index: \$\{\{ matrix\.index \}\}$/m);
			const wait = steps.at(-1);
			const command = wait.slice(wait.indexOf('        run: ')).replace(/\s+/g, ' ');
			assert.ok(
				command.includes(
					'node scripts/ci/e2e-stack-wait.mjs --handover-dir "$HANDOVER_DIR" --account-index "$INDEX" --accounts "$ACCOUNTS" --pr-stacks blocks-hosting- "$PR"',
				),
				command,
			);
			assert.match(wait, /^ {10}ACCOUNTS: \$\{\{ strategy\.job-total \}\}$/m);
			// From the parsed YAML: the exact command, in the leg's own account, on
			// the directory the download wrote, and nothing that lets a leftover pass.
			const parsedJob = parse(yml).jobs['teardown-verify-hosting'];
			const parsedWait = parsedJob.steps.at(-1);
			assert.equal(
				parsedWait.run,
				'node scripts/ci/e2e-stack-wait.mjs --handover-dir "$HANDOVER_DIR" --account-index "$INDEX" --accounts "$ACCOUNTS" --pr-stacks blocks-hosting- "$PR"',
			);
			assert.equal(parsedWait.env.INDEX, '${{ matrix.index }}');
			assert.equal(parsedWait.env.HANDOVER_DIR, parsedJob.steps[0].with.path);
			assert.equal(parsedWait.env.PR, '${{ github.event.pull_request.number || github.run_id }}');
			assert.equal(parsedJob['continue-on-error'], undefined, 'Verify must fail on a leftover');
			assert.deepEqual(Object.keys(parsedJob.strategy.matrix), ['index'], 'no include or exclude');
			for (const st of parsedJob.steps) {
				assert.equal(st.if, undefined, `${st.name ?? st.uses}: no step is conditional`);
				assert.equal(st['continue-on-error'], undefined, `${st.name ?? st.uses}: continue-on-error`);
				assert.equal(st.shell, undefined, `${st.name ?? st.uses}: shell`);
			}
			assert.equal(parse(yml).defaults?.run?.shell, undefined);
			assert.equal(parsedJob.defaults?.run?.shell, undefined);
			// Nothing may skip the wait: the PR's stacks are listed even without a hand-over.
			assert.ok(steps.every((st) => !/^ {8}if: /m.test(st)), 'no step is conditional');
		});

		it('passes values through env, never into the shell text', () => {
			for (const st of steps) {
				const i = st.search(/^ {8}run: /m);
				if (i >= 0) assert.doesNotMatch(st.slice(i), /\$\{\{/);
			}
		});

	});
});

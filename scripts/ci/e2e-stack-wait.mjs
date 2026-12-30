#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Waits for the CloudFormation stack deletes an E2E job started with
// scripts/ci/e2e-teardown.mjs, so the job itself doesn't have to.
//
// Usage: node scripts/ci/e2e-stack-wait.mjs [--handover <file>]...
//   [--handover-dir <dir> --account-index <i> --accounts <n>]
//   [--pr-stacks <prefix> <pr>] [<stack>...]
//
// E2E Teardown Verify runs it. It waits until every stack is gone. A stack that
// lands in DELETE_FAILED gets its delete re-issued after a backoff (an API
// Gateway throttle, the most common cause, clears on its own). Before that, like
// the retries of `destroy`, it empties the stack's buckets that CloudFormation
// could not delete because they hold objects: CloudFront can deliver access logs
// after autoDeleteObjects emptied the log bucket, and a retried delete does not
// empty it again. A stack still DELETE_FAILED after the retries,
// or not gone within the budget, fails the step: it is named in an error
// annotation and in the job summary, with the resources that blocked the
// delete. cleanup-stacks.yml reclaims it later.
//
// Stack names come from e2e-teardown.mjs's `stacks` output; arguments may hold
// several space-separated names.
//
// `--handover <file>` (repeatable) reads the hand-over file of an E2E Hosting
// leg: `<sandbox id>@<BLOCKS_STACK_SUFFIX>` followed by the stacks its teardown
// left, space-separated; a stack name that is not that checkout's is refused.
// `--handover-dir <dir> --account-index <i> --accounts <n>` reads every
// `hosting-teardown-<i>-*.txt` in <dir> (a missing <dir> has none) and fails on
// a file for an index of n or more, which no E2E Teardown Verify (hosting) leg
// would check.
//
// With hand-overs it lists the account's stacks once and waits for every root
// stack of a handed-over checkout too (the match e2e-teardown.mjs deletes by),
// so a stack the teardown never handed over (its delete was refused, its step
// was cut off) is still waited for, its delete issued if none runs, and failed
// on if it is not gone. With `--pr-stacks`, a hand-over must carry that PR's
// suffix (`pr-<pr>-<leg>`) and its stacks must start with <prefix>, so a bad
// hand-over cannot reach another PR's stacks. `--pr-stacks <prefix> <pr>` adds every root stack whose
// name starts with <prefix> and ends with `-pr-<pr>-<leg>` (the E2E Hosting
// suffix): this catches a leg whose hand-over never arrived and an earlier run's
// leftovers of the same PR. A listing that fails fails the step: it could not
// tell what was left.
//
// It counts the API Gateway 429s (Too Many Requests) it sees on failed
// AWS::ApiGateway::* and AWS::ApiGatewayV2::* resource deletes, the top cause of a failed E2E delete,
// once per failed delete, and reports the count per stack and in all.
//
// Env: E2E_WAIT_BUDGET_SECONDS (default 2400), E2E_WAIT_POLL_MS (default 15000),
// E2E_WAIT_RETRY_DELAYS_MS (default "60000,120000"; each delay is a minimum,
// lengthened by up to 40% at random so stacks that failed together are not
// re-issued together),
// GITHUB_STEP_SUMMARY.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { LIVE_STATUSES, stackMatcher, validId, validSuffix } from './_stack-match.mjs';

// stackMatcher, narrowed to the --pr-stacks prefix when one is given.
function checkoutMatcher(id, suffix) {
	const { ours } = stackMatcher(id, suffix);
	return { ours: (name) => ours(name) && (!prStacks || name.startsWith(prStacks.prefix)) };
}

const USAGE =
	'Usage: node scripts/ci/e2e-stack-wait.mjs [--handover <file>]... ' +
	'[--handover-dir <dir> --account-index <i> --accounts <n>] [--pr-stacks <prefix> <pr>] [<stack>...]';
const usage = (why) => {
	console.error(USAGE);
	if (why) console.error(why);
	process.exit(2);
};
const words = [];
const checkouts = [];
const files = [];
let dir;
let accountIndex;
let accounts;
let prStacks;
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	const value = () => process.argv[++i] ?? usage(`${arg} needs a value`);
	if (arg === '--handover') files.push(value());
	else if (arg === '--handover-dir') dir = value();
	else if (arg === '--account-index') accountIndex = value();
	else if (arg === '--accounts') accounts = value();
	else if (arg === '--pr-stacks') prStacks = { prefix: value(), pr: value() };
	else words.push(...arg.split(/\s+/));
}
if (dir !== undefined) {
	if (!/^\d+$/.test(accountIndex ?? '') || !/^[1-9]\d*$/.test(accounts ?? '')) {
		usage('--handover-dir needs --account-index and --accounts');
	}
	for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
		const m = name.match(/^hosting-teardown-(\d+)-[A-Za-z0-9-]+\.txt$/);
		if (!m) usage(`Not a hand-over file: ${JSON.stringify(name)}`);
		if (Number(m[1]) >= Number(accounts)) {
			console.log(`::error title=E2E teardown verify::${name} is for account index ${m[1]}, which no leg of this job checks (${accounts} accounts); add the index to its matrix.`);
			process.exit(1);
		}
		if (m[1] === String(Number(accountIndex))) files.push(join(dir, name));
	}
	console.log(`Hand-overs for account index ${accountIndex}: ${files.length}.`);
}
if (prStacks && (!/^[A-Za-z][A-Za-z0-9-]*-$/.test(prStacks.prefix) || !/^\d+$/.test(prStacks.pr))) {
	usage(`--pr-stacks needs a prefix ending in '-' and a PR number, got '${prStacks.prefix}' '${prStacks.pr}'`);
}
for (const file of files) {
	const [checkout, ...left] = readFileSync(file, 'utf8').trim().split(/\s+/);
	const at = checkout.indexOf('@');
	const [id, suffix] = [checkout.slice(0, at), checkout.slice(at + 1)];
	if (at < 0 || !validId(id) || (suffix && !validSuffix(suffix))) {
		usage(`${file} does not start with <sandbox id>@<suffix>: '${checkout}'`);
	}
	if (prStacks && !suffix.startsWith(`pr-${prStacks.pr}-`)) {
		usage(`${file} is not a hand-over of PR ${prStacks.pr}: suffix '${suffix}'`);
	}
	// Only the checkout's own stacks: Verify may delete what it waits for.
	const { ours } = checkoutMatcher(id, suffix);
	const foreign = left.filter((name) => !ours(name));
	if (foreign.length) usage(`${file} names stacks that are not ${checkout}'s: ${foreign.join(', ')}`);
	checkouts.push({ id, suffix, file });
	words.push(...left);
}
const stacks = [...new Set(words.filter(Boolean))];
// CloudFormation stack names; anything else did not come from e2e-teardown.mjs.
const bad = stacks.filter((s) => !/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(s));
if (bad.length) {
	console.error(USAGE);
	console.error(`Not a stack name: ${bad.join(', ')}`);
	process.exit(2);
}

const started = Date.now();
const deadline = started + Number(process.env.E2E_WAIT_BUDGET_SECONDS ?? 2400) * 1000;
const pollMs = Number(process.env.E2E_WAIT_POLL_MS ?? 15_000);
const retryDelays = (process.env.E2E_WAIT_RETRY_DELAYS_MS ?? '60000,120000').split(',').filter(Boolean).map(Number);

const error = (msg) => console.log(`::error title=E2E teardown verify::${msg}`);
const warning = (msg) => console.log(`::warning title=E2E teardown verify::${msg}`);
const minutes = (ms) => (ms / 60_000).toFixed(1);

const aws = (...cmd) => awsCli('cloudformation', ...cmd);

function awsCli(...cmd) {
	const timeout = Math.max(10_000, Math.min(60_000, deadline - Date.now()));
	const r = spawnSync('aws', [...cmd, '--output', 'json', '--cli-read-timeout', '20'], {
		encoding: 'utf8',
		// A page of 1000 object versions can pass the default 1 MiB.
		maxBuffer: 16 * 1024 * 1024,
		timeout,
	});
	const err = (r.error?.message ?? r.stderr ?? '').trim();
	return { ok: r.status === 0, out: r.stdout, err: err || `aws exited ${r.status}` };
}

// Status of a stack by name: 'gone' once it no longer exists, `unknown (...)`
// when the call failed (throttling, a blip), which the callers poll through.
function statusOf(name) {
	const r = aws('describe-stacks', '--stack-name', name, '--query', 'Stacks[0].StackStatus');
	if (r.ok) return JSON.parse(r.out);
	return /does not exist/.test(r.err) ? 'gone' : `unknown (${r.err})`;
}

// Errors that won't clear by polling.
const FATAL = /AccessDenied|not authorized|ExpiredToken|InvalidClientTokenId|UnrecognizedClient/;

// The account the buckets must belong to, looked up once.
let account;

// Deletes every object version and delete marker in a bucket, a page at a time.
// A failure is only a warning: the re-issued delete then fails on the bucket
// again, and the stack is reported.
function emptyBucket(stack, bucket) {
	const failed = (why) => warning(`${stack}: could not empty ${bucket}: ${why}`);
	if (!account) {
		const id = awsCli('sts', 'get-caller-identity', '--query', 'Account');
		if (!id.ok) return failed(id.err);
		account = JSON.parse(id.out);
	}
	const target = ['--bucket', bucket, '--expected-bucket-owner', account];
	const dir = mkdtempSync(join(tmpdir(), 'e2e-stack-wait-'));
	let deleted = 0;
	try {
		while (Date.now() < deadline) {
			// One raw page: at most 1000 versions and delete markers together, the
			// most delete-objects takes. (--max-items counts the versions only.)
			const page = awsCli('s3api', 'list-object-versions', ...target, '--no-paginate');
			if (!page.ok) return failed(page.err);
			const { Versions, DeleteMarkers } = JSON.parse(page.out || '{}');
			const objects = [...(Versions ?? []), ...(DeleteMarkers ?? [])].map(({ Key, VersionId }) => ({ Key, VersionId }));
			if (objects.length === 0) {
				console.log(`${stack}: emptied ${bucket} (${deleted} objects).`);
				return;
			}
			// In a file: a full page can be longer than a command-line argument may be.
			const file = join(dir, 'delete.json');
			writeFileSync(file, JSON.stringify({ Objects: objects, Quiet: true }));
			const r = awsCli('s3api', 'delete-objects', ...target, '--delete', `file://${file}`);
			if (!r.ok) return failed(r.err);
			// The call succeeds even when single objects could not be deleted.
			const errors = JSON.parse(r.out || '{}').Errors ?? [];
			if (errors.length) return failed(`${errors.length} objects, first ${errors[0].Key}: ${errors[0].Code} ${errors[0].Message}`);
			deleted += objects.length;
		}
		failed('out of time');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Re-issues the delete of a DELETE_FAILED stack, after the next backoff in
// retryDelays. `s` keeps the schedule; returns false once the retries are spent.
function retryDelete(name, s, now) {
	if (s.retries >= retryDelays.length) return false;
	if (!s.retryAt) {
		const delay = Math.round(retryDelays[s.retries] * (1 + 0.4 * Math.random()));
		s.retryAt = now + delay;
		console.log(`${name}: DELETE_FAILED, ${s.blockers}; retrying in ${Math.round(delay / 1000)} s.`);
	} else if (now >= s.retryAt) {
		for (const bucket of s.fullBuckets) emptyBucket(name, bucket);
		const r = aws('delete-stack', '--stack-name', name);
		console.log(`${name}: re-issued the delete${r.ok ? '' : ` (failed: ${r.err})`}.`);
		s.retries++;
		s.retryAt = 0;
		// The next DELETE_FAILED is a new failure, with its own blockers, once
		// the delete was accepted.
		if (r.ok) s.failSeen = false;
		// DescribeStacks can lag the accepted delete for a moment.
		s.grace = 2;
	}
	return true;
}

// API Gateway's throttle on a resource delete, as CloudFormation reports it.
const THROTTLED_429 = /Status Code: 429|Too Many Requests|TooManyRequests/i;

// The resources CloudFormation could not delete, with its reasons. Records them
// on `s` once per failed delete, with the buckets that were not empty, and
// counts the ones API Gateway throttled.
function observeFailure(name, s) {
	if (s.failSeen) return;
	s.failSeen = true;
	s.fullBuckets = [];
	const r = aws(
		'list-stack-resources',
		'--stack-name',
		name,
		'--query',
		"StackResourceSummaries[?ResourceStatus=='DELETE_FAILED'].[LogicalResourceId, ResourceType, ResourceStatusReason, PhysicalResourceId]",
	);
	if (!r.ok) {
		s.blockers = `(could not list its resources: ${r.err})`;
		return;
	}
	const rows = JSON.parse(r.out || '[]');
	s.throttled += rows.filter(([, type, why]) => /^AWS::ApiGateway(V2)?::/.test(type ?? '') && THROTTLED_429.test(why ?? '')).length;
	s.fullBuckets = rows.filter(([, type, why, id]) => type === 'AWS::S3::Bucket' && id && /not empty/i.test(why ?? '')).map((row) => row[3]);
	s.blockers = rows.length ? rows.map(([id, type, why]) => `${id} (${type}): ${why}`).join('; ') : '(no failed resource listed)';
}

// Adds the root stacks of each handed-over checkout that are still listed, so a
// stack its teardown did not hand over is waited for too. False when the
// listing failed.
// The stacks only --pr-stacks found, named as such if they fail.
const swept = new Set();

async function findCheckoutStacks() {
	if (checkouts.length === 0 && !prStacks) return true;
	let r = aws(
		'list-stacks',
		'--stack-status-filter',
		...LIVE_STATUSES,
		'--query',
		'StackSummaries[].{StackName: StackName, ParentId: ParentId}',
	);
	for (let i = 0; i < 4 && !r.ok && !FATAL.test(r.err) && Date.now() + pollMs < deadline; i++) {
		console.log(`ListStacks: ${r.err}; retrying.`);
		await sleep(pollMs);
		r = aws(
			'list-stacks',
			'--stack-status-filter',
			...LIVE_STATUSES,
			'--query',
			'StackSummaries[].{StackName: StackName, ParentId: ParentId}',
		);
	}
	if (!r.ok) {
		error(`Could not list the stacks, so stacks a teardown did not hand over go unchecked: ${r.err}`);
		return false;
	}
	const roots = JSON.parse(r.out || '[]').filter((st) => !st.ParentId);
	for (const { id, suffix, file } of checkouts) {
		const { ours } = checkoutMatcher(id, suffix);
		for (const { StackName: name } of roots.filter((st) => ours(st.StackName))) {
			if (stacks.includes(name)) continue;
			warning(`${name} (from ${file}) was not handed over by its job's teardown; waiting for it too.`);
			stacks.push(name);
		}
	}
	if (prStacks) {
		// `-pr-<pr>-` and a leg name after it (stack names hold no other characters).
		const token = `-pr-${prStacks.pr}-`;
		const hasTail = (name) => {
			const at = name.lastIndexOf(token);
			return at >= 0 && /^[A-Za-z0-9-]+$/.test(name.slice(at + token.length));
		};
		for (const { StackName: name } of roots) {
			if (stacks.includes(name) || !name.startsWith(prStacks.prefix) || !hasTail(name)) continue;
			warning(
				`${name} is a stack of PR ${prStacks.pr} that no hand-over names (an earlier run's, or a leg whose hand-over never arrived); waiting for it too.`,
			);
			stacks.push(name);
			swept.add(name);
		}
	}
	return true;
}

// Statuses that end an operation without deleting the stack: the teardown's
// delete never started (or was refused), so issue it again.
const SETTLED = /^(CREATE|UPDATE|IMPORT|ROLLBACK|UPDATE_ROLLBACK|IMPORT_ROLLBACK)_(COMPLETE|FAILED)$/;

async function waitForStacks() {
	const listed = await findCheckoutStacks();
	if (stacks.length === 0) {
		if (listed) console.log('No stack is left to wait for.');
		return listed ? 0 : 1;
	}
	const state = new Map(stacks.map((n) => [n, { retries: 0, retryAt: 0, grace: 0, reissued: false, throttled: 0 }]));
	const pending = () => [...state].filter(([, s]) => s.result === undefined);
	for (let last = false; pending().length; ) {
		// Past the deadline, one more poll, then whatever is left has failed.
		last = Date.now() >= deadline;
		for (const [name, s] of pending()) {
			const now = Date.now();
			s.last = statusOf(name);
			const inGrace = s.grace > 0;
			if (inGrace) s.grace--;
			// A fresh backoff only once the stack left DELETE_FAILED, not on a failed poll.
			if (s.last !== 'DELETE_FAILED' && !s.last.startsWith('unknown')) {
				s.retryAt = 0;
				s.failSeen = false;
			}
			if (s.last === 'gone') {
				s.result = 'deleted';
				s.ms = now - started;
				console.log(`${name}: deleted (${minutes(s.ms)} min).`);
			} else if (s.last.startsWith('unknown') && FATAL.test(s.last)) {
				s.result = `cannot check it: ${s.last}`;
			} else if (s.last === 'DELETE_FAILED' && !inGrace) {
				observeFailure(name, s);
				if (!retryDelete(name, s, now)) s.result = 'DELETE_FAILED';
			} else if (SETTLED.test(s.last) && !s.reissued) {
				const r = aws('delete-stack', '--stack-name', name);
				console.log(`${name}: ${s.last}, no delete running; issued it${r.ok ? '' : ` (failed: ${r.err})`}.`);
				s.reissued = true;
				s.grace = 2;
			} else if (SETTLED.test(s.last) && !inGrace) {
				s.result = `${s.last}, the delete did not start`;
			}
			if (last && s.result === undefined) {
				s.result = `not deleted after ${minutes(Date.now() - started)} min (${s.last})`;
				if (s.last === 'DELETE_FAILED') observeFailure(name, s);
			}
		}
		if (pending().length) await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
	}

	const failed = [...state].filter(([, s]) => s.result !== 'deleted');
	// A failed listing already said so; the stacks handed over were still waited for.
	for (const [name, s] of failed) {
		const origin = swept.has(name) ? ' (no hand-over of this run names it: an earlier run left it, or a hand-over never arrived)' : '';
		error(`${name}${origin}: ${s.result}${s.blockers ? `. Blocked by ${s.blockers}` : ''}`);
	}
	const throttled = [...state.values()].reduce((n, s) => n + s.throttled, 0);
	console.log(`::notice title=E2E teardown verify::API Gateway 429s on resource deletes: ${throttled} in ${state.size} stacks.`);
	if (process.env.GITHUB_STEP_SUMMARY) {
		const rows = [...state].map(([name, s]) => {
			const result = s.result === 'deleted' ? 'deleted' : `**${s.result}**`;
			const waited = s.ms === undefined ? '-' : minutes(s.ms);
			return `| \`${name}\` | ${result} | ${waited} | ${s.retries} | ${s.throttled} | ${(s.blockers || '').replaceAll('|', '\\|')} |`;
		});
		const title = failed.length ? `${failed.length} of ${state.size} stacks not deleted` : `${state.size} stacks deleted`;
		appendFileSync(
			process.env.GITHUB_STEP_SUMMARY,
			[
				`### E2E teardown: ${title}`,
				'',
				'Waited: minutes from the start of this step until the stack was gone.',
				`429s: failed API Gateway resource deletes throttled (Too Many Requests), ${throttled} in all.`,
				failed.length ? 'cleanup-stacks.yml reclaims the stacks left behind.' : '',
				'',
				'| Stack | Result | Waited | Retries | 429s | Blocked by |',
				'|---|---|---|---|---|---|',
				...rows,
				'',
			].join('\n'),
		);
	}
	return failed.length || !listed ? 1 : 0;
}

process.exit(stacks.length === 0 && checkouts.length === 0 && !prStacks ? 0 : await waitForStacks());

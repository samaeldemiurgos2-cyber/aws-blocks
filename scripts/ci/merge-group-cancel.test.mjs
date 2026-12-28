// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Tests for Cancel Superseded Merge Groups (the cancel-superseded job in
// .github/workflows/pr-checks.yml): its step script runs against a stub `gh`
// that serves fixture runs and records the cancels.
//
// Run: node --test scripts/ci/merge-group-cancel.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const WORKFLOW = fileURLToPath(new URL('../../.github/workflows/pr-checks.yml', import.meta.url));
const job = parse(readFileSync(WORKFLOW, 'utf8')).jobs['cancel-superseded'];

const OWN = 'gh-readonly-queue/main/pr-12-bbbb';
const OWN_CREATED = '2026-12-11T10:00:00Z';

// `gh api repos/R/actions/runs/<id>` prints the run's created_at,
// `gh api --paginate ...status=<s>...` prints the TSV rows of fixture <s>,
// `gh run cancel <id>` records the id.
const STUB = `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = run ] && [ "$2" = cancel ]; then echo "$3" >> "$DIR/cancelled"; exit 0; fi
if [ "$1" = api ] && [ "$2" = --paginate ]; then
  status=$(sed -nE 's/.*status=([a-z_]+).*/\\1/p' <<<"$3")
  [ -f "$DIR/$status" ] && cat "$DIR/$status"
  exit 0
fi
if [ "$1" = api ]; then echo "$OWN_CREATED"; exit 0; fi
echo "unexpected gh $*" >&2; exit 2
`;

/** Runs the step with `runs` (status → [id, branch, created, path]); returns the cancelled ids. */
function run(runs, headRef = `refs/heads/${OWN}`) {
	const dir = mkdtempSync(join(tmpdir(), 'mq-cancel-'));
	writeFileSync(join(dir, 'gh'), STUB);
	chmodSync(join(dir, 'gh'), 0o755);
	for (const [status, rows] of Object.entries(runs)) {
		writeFileSync(join(dir, status), rows.map((r) => `${r.join('\t')}\n`).join(''));
	}
	const r = spawnSync('bash', ['-e', '-c', job.steps[0].run], {
		env: {
			PATH: `${dir}:${process.env.PATH}`,
			DIR: dir,
			OWN_CREATED,
			GH_REPO: 'owner/repo',
			HEAD_REF: headRef,
			RUN_ID: '100',
		},
		encoding: 'utf8',
	});
	const file = join(dir, 'cancelled');
	const cancelled = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
	return { status: r.status, stdout: r.stdout, cancelled };
}

const EARLIER = '2026-12-11T09:00:00Z';
const LATER = '2026-12-11T11:00:00Z';
const E2E = '.github/workflows/pr-e2e.yml';

describe('Cancel Superseded Merge Groups', () => {
	it('runs only in the merge queue, checks out nothing and only gets actions: write', () => {
		assert.equal(job.if, "github.event_name == 'merge_group'");
		assert.deepEqual(job.permissions, { actions: 'write' });
		assert.equal(job.steps.length, 1);
		assert.ok(!job.steps.some((s) => s.uses));
	});

	it("cancels the older runs of this PR's earlier merge groups in every workflow the queue runs", () => {
		const r = run({
			in_progress: [
				[1, 'gh-readonly-queue/main/pr-12-aaaa', EARLIER, E2E],
				[2, 'gh-readonly-queue/main/pr-12-aaaa', EARLIER, '.github/workflows/pr-e2e-hosting.yml'],
				[5, 'gh-readonly-queue/main/pr-12-aaaa', EARLIER, '.github/workflows/e2e-amplify-interop.yml'],
			],
			queued: [[3, 'gh-readonly-queue/main/pr-12-cccc', EARLIER, '.github/workflows/pr-checks.yml']],
			waiting: [[4, 'gh-readonly-queue/main/pr-12-aaaa', EARLIER, '.github/workflows/pr-e2e-compute.yml']],
		});
		assert.equal(r.status, 0, r.stdout);
		assert.deepEqual(r.cancelled.sort(), ['1', '2', '3', '4', '5']);
	});

	it("leaves this group's runs, other PRs, newer runs and other workflows alone", () => {
		const r = run({
			in_progress: [
				[1, OWN, EARLIER, E2E],
				[2, 'gh-readonly-queue/main/pr-123-aaaa', EARLIER, E2E],
				[3, 'gh-readonly-queue/main/pr-1-aaaa', EARLIER, E2E],
				[4, 'gh-readonly-queue/main/pr-12-aaaa', LATER, E2E],
				[5, 'gh-readonly-queue/main/pr-12-aaaa', EARLIER, '.github/workflows/codeql.yml'],
			],
		});
		assert.equal(r.status, 0, r.stdout);
		assert.deepEqual(r.cancelled, []);
	});

	it('fails on a ref that is not a merge group ref', () => {
		const r = run({}, 'refs/heads/main');
		assert.equal(r.status, 1);
		assert.match(r.stdout, /::error::Unexpected merge group ref/);
	});
});

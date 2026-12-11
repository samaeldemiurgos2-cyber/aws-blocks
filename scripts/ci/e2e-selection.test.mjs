// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for scripts/ci/e2e-selection.sh, run against throwaway git repos,
// plus a check that every E2E job in the PR workflows (_pr-workflows.mjs) is
// wired to its output.
//
// Run: node --test scripts/ci/e2e-selection.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { PR_WORKFLOWS } from './_pr-workflows.mjs';

const SCRIPT = fileURLToPath(new URL('./e2e-selection.sh', import.meta.url));
const WORKFLOWS = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
const ALL = [
	'compute-smoke',
	'hosting',
	'production',
	'sandbox',
	'sandbox-vpc',
	'supabase',
	'telemetry',
	'templates',
	'templates-windows',
];

// The E2E jobs that are required checks.
const REQUIRED = ['production', 'sandbox', 'templates', 'templates-windows'];

// Isolated from the user's git config (hooks, signing, default branch).
const GIT_ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_AUTHOR_NAME: 'test',
	GIT_AUTHOR_EMAIL: 'test@example.com',
	GIT_COMMITTER_NAME: 'test',
	GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd, ...args) {
	const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

/**
 * A repo whose origin/main has one commit, with a PR head commit on top that
 * adds `files` and has the commit message `message`. `base` maps more paths to
 * their contents in the origin/main commit.
 */
function repo(files, message = 'change', base = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'e2e-selection-'));
	git(dir, 'init', '-q', '-b', 'main');
	writeFileSync(join(dir, 'README.md'), 'base\n');
	for (const [file, content] of Object.entries(base)) {
		mkdirSync(join(dir, file, '..'), { recursive: true });
		writeFileSync(join(dir, file), content);
	}
	git(dir, 'add', '.');
	git(dir, 'commit', '-q', '-m', 'base');
	git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	for (const file of files) {
		mkdirSync(join(dir, file, '..'), { recursive: true });
		writeFileSync(join(dir, file), `${file}\n`);
	}
	writeFileSync(join(dir, '.msg'), message);
	git(dir, 'add', '--', ...files);
	git(dir, 'commit', '-q', '-F', '.msg');
	return dir;
}

function select(dir) {
	const output = join(dir, '.output');
	writeFileSync(output, '');
	const r = spawnSync('bash', [SCRIPT, 'origin/main'], {
		cwd: dir,
		env: { ...GIT_ENV, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, '.summary'), E2E_ACCOUNT: '1' },
		encoding: 'utf8',
	});
	const out = Object.fromEntries(
		readFileSync(output, 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => {
				const i = line.indexOf('=');
				return [line.slice(0, i), JSON.parse(line.slice(i + 1))];
			}),
	);
	const summaryFile = join(dir, '.summary');
	const summary = existsSync(summaryFile) ? readFileSync(summaryFile, 'utf8') : '';
	return { status: r.status, stdout: r.stdout, summary, ...out };
}

/**
 * Each top-level job of a workflow file's text, by id, from its `  id:` line
 * (a trailing comment allowed) to the next one.
 */
function jobsOf(yml) {
	return Object.fromEntries(
		yml
			.split(/^(?=  [A-Za-z_][\w-]*:[ \t]*(?:#.*)?$)/m)
			.slice(1)
			.map((block) => [block.slice(2, block.indexOf(':')), block]),
	);
}

/**
 * Every job in the workflow files under `dir` that runs `cdk deploy` on the
 * BlocksTestVpc stack in a `run:` step, with its job-level concurrency group.
 * The files are parsed as YAML, so quoting, comments and block scalars are
 * read the way GitHub reads them. In a script, shell comment lines are
 * dropped, then line continuations are joined. A group's
 * `needs.<job>.outputs.` is written `needs.*.outputs.`, so two jobs that read
 * the same slot output from different jobs compare equal. It reads `run:`
 * steps only: a deploy inside a composite action or a called reusable
 * workflow is not seen.
 */
function testVpcDeployers(dir) {
	const found = [];
	for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
		const workflow = parse(readFileSync(join(dir, file), 'utf8')) ?? {};
		for (const [job, def] of Object.entries(workflow.jobs ?? {})) {
			const deploys = (def?.steps ?? []).some((step) => {
				if (typeof step?.run !== 'string') return false;
				const script = step.run
					.replace(/\r\n/g, '\n')
					.split('\n')
					.filter((line) => !line.trim().startsWith('#'))
					.join('\n')
					.replace(/\\\n[ \t]*/g, ' ');
				return /\bcdk deploy\b[^\n]*(?<![\w-])BlocksTestVpc(?![\w-])/.test(script);
			});
			if (!deploys) continue;
			const { concurrency } = def;
			const raw = typeof concurrency === 'string' ? concurrency : concurrency?.group;
			const group = typeof raw === 'string' ? raw.replace(/needs\.[\w-]+\.outputs\./g, 'needs.*.outputs.') : null;
			found.push({ job: `${file} ${job}`, group });
		}
	}
	return found;
}

/** Fails unless every BlocksTestVpc deployer has a concurrency group, and they all share one. */
function assertOneTestVpcGroup(deployers) {
	const message =
		'Every job that deploys BlocksTestVpc must share one concurrency group: AWS allows one private-DNS ' +
		'interface endpoint per service per VPC, so two of them at once fail a deploy. Deployers: ' +
		JSON.stringify(deployers);
	assert.ok(
		deployers.every((d) => d.group),
		message,
	);
	assert.equal(new Set(deployers.map((d) => d.group)).size, 1, message);
}

const SOURCE = ['packages/core/src/a.ts'];
const CI_ONLY = ['.github/workflows/x.yml'];

/** The root and test-apps/vpc-smoke package.json files, with the app's sandbox script. */
function vpcSmoke(sandboxScript, rootScript = 'cd test-apps/vpc-smoke && npm run test:e2e:sandbox') {
	return {
		'package.json': JSON.stringify({ scripts: { 'test:e2e:sandbox:vpc': rootScript } }),
		'test-apps/vpc-smoke/package.json': JSON.stringify({ scripts: { 'test:e2e:sandbox': sandboxScript } }),
	};
}
const VPC_OFF = vpcSmoke("echo 'No VPC-dependent BBs on main yet \u2014 skipping' && exit 0");
const WITHOUT_VPC = ALL.filter((job) => job !== 'sandbox-vpc');

describe('e2e-selection.sh', () => {
	it('runs every job for a source change without a trailer', () => {
		const r = select(repo(SOURCE));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ALL);
		assert.deepEqual(r.blocked, []);
		assert.deepEqual(r.run, ALL);
	});

	it('counts test-apps/ as a source change', () => {
		assert.deepEqual(select(repo(['test-apps/x/a.ts'])).e2e, ALL);
	});

	it('runs nothing for a CI-only change without a trailer', () => {
		const r = select(repo(CI_ONLY));
		assert.equal(r.status, 0);
		assert.deepEqual([r.e2e, r.blocked, r.run], [[], [], []]);
	});

	it('runs the trailer subset on a CI-only change', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbox, hosting\n'));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ['hosting', 'sandbox']);
		assert.deepEqual(r.blocked, []);
		assert.deepEqual(r.run, ['hosting', 'sandbox']);
	});

	it('blocks the jobs a subset leaves out on a source change', () => {
		const r = select(repo(SOURCE, 'src\n\nE2E: sandbox\n'));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ['sandbox']);
		assert.deepEqual(
			r.blocked,
			ALL.filter((job) => job !== 'sandbox'),
		);
		assert.deepEqual(r.run, ALL);
		assert.match(r.stdout, /::error::The E2E trailer leaves out/);
	});

	it('runs every job for E2E: all', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: all\n'));
		assert.deepEqual(r.e2e, ALL);
		assert.deepEqual(r.blocked, []);
	});

	it('ignores case and duplicates, and combines several trailers', () => {
		const r = select(repo(CI_ONLY, 'ci\n\ne2e: Sandbox,SANDBOX\nE2E: hosting\n'));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ['hosting', 'sandbox']);
	});

	it('joins a value folded onto the next line', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbox,\n  hosting\n'));
		assert.deepEqual(r.e2e, ['hosting', 'sandbox']);
	});

	it('ignores an E2E: line that is not in the trailer block', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbox\n\nnot a trailer block\n'));
		assert.deepEqual(r.e2e, []);
	});

	it('blocks every job for an unknown name on a source change, without failing', () => {
		const r = select(repo(SOURCE, 'src\n\nE2E: sandbox, sandbx\n'));
		assert.equal(r.status, 0);
		assert.match(r.stdout, /::error::Unknown E2E job 'sandbx'/);
		assert.deepEqual(r.e2e, []);
		assert.deepEqual(r.blocked, ALL);
		assert.deepEqual(r.run, ALL);
	});

	it('fails for an unknown name on a CI-only change', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbx\n'));
		assert.equal(r.status, 1);
		assert.match(r.stdout, /::error::Unknown E2E job 'sandbx'/);
	});

	for (const value of ['*', '$(id)', '`id`', 'sandbox;id', '::add-mask::x', '"]']) {
		it(`rejects ${value} as an unknown name`, () => {
			const r = select(repo(SOURCE, `src\n\nE2E: ${value}\n`));
			assert.equal(r.status, 0);
			assert.deepEqual(r.e2e, []);
			assert.deepEqual(r.blocked, ALL);
		});
	}

	describe('while the VPC smoke suite is switched off', () => {
		it('leaves sandbox-vpc out of a source change, without blocking it', () => {
			const r = select(repo(SOURCE, 'src', VPC_OFF));
			assert.equal(r.status, 0);
			assert.deepEqual(r.e2e, WITHOUT_VPC);
			assert.deepEqual(r.blocked, []);
			assert.deepEqual(r.run, WITHOUT_VPC);
			assert.match(r.stdout, /E2E VPC Smoke is left out/);
		});

		it('leaves it out of E2E: all', () => {
			const r = select(repo(CI_ONLY, 'ci\n\nE2E: all\n', VPC_OFF));
			assert.deepEqual(r.e2e, WITHOUT_VPC);
			assert.deepEqual(r.blocked, []);
		});

		it('runs nothing for E2E: sandbox-vpc, without failing', () => {
			const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbox-vpc\n', VPC_OFF));
			assert.equal(r.status, 0);
			assert.deepEqual([r.e2e, r.blocked, r.run], [[], [], []]);
		});

		it('says nothing when sandbox-vpc would not have run anyway', () => {
			const r = select(repo(CI_ONLY, 'ci', VPC_OFF));
			assert.deepEqual([r.e2e, r.blocked, r.run], [[], [], []]);
			assert.doesNotMatch(r.stdout, /E2E VPC Smoke is left out/);
			assert.doesNotMatch(r.summary, /E2E VPC Smoke is left out/);
		});

		it('flags the skip as a warning annotation and in the step summary', () => {
			const r = select(repo(SOURCE, 'src', VPC_OFF));
			assert.match(r.stdout, /^::warning::E2E VPC Smoke is left out: .*issues\/987/m);
			assert.match(r.summary, /^E2E VPC Smoke is left out: .*issues\/987/m);
		});

		it('still blocks the other jobs a subset leaves out', () => {
			const r = select(repo(SOURCE, 'src\n\nE2E: sandbox\n', VPC_OFF));
			assert.deepEqual(r.e2e, ['sandbox']);
			assert.deepEqual(
				r.blocked,
				WITHOUT_VPC.filter((job) => job !== 'sandbox'),
			);
		});
	});

	for (const [what, files] of [
		['the app script runs tests', vpcSmoke('BLOCKS_TEST_ENV=sandbox tsx -C browser test/vpc-smoke.test.ts')],
		['the app script echoes and then runs tests', vpcSmoke("echo 'deploying' && tsx test/vpc-smoke.test.ts")],
		[
			'the root script no longer runs the app script',
			vpcSmoke("echo 'skipping' && exit 0", 'cd test-apps/vpc-smoke && tsx test/vpc-smoke.test.ts'),
		],
		['the app package.json is missing', { 'package.json': VPC_OFF['package.json'] }],
		['the app package.json is not JSON', { ...VPC_OFF, 'test-apps/vpc-smoke/package.json': '{' }],
		[
			'the app script has a post hook',
			{
				...VPC_OFF,
				'test-apps/vpc-smoke/package.json': JSON.stringify({
					scripts: { 'test:e2e:sandbox': "echo 'skipping' && exit 0", 'posttest:e2e:sandbox': 'tsx t.ts' },
				}),
			},
		],
		[
			'the root script has a pre hook',
			{
				...VPC_OFF,
				'package.json': JSON.stringify({
					scripts: {
						'pretest:e2e:sandbox:vpc': 'tsx t.ts',
						'test:e2e:sandbox:vpc': 'cd test-apps/vpc-smoke && npm run test:e2e:sandbox',
					},
				}),
			},
		],
	]) {
		it(`runs sandbox-vpc when ${what}`, () => {
			const r = select(repo(SOURCE, 'src', files));
			assert.equal(r.status, 0);
			assert.deepEqual(r.e2e, ALL);
			assert.doesNotMatch(r.stdout, /E2E VPC Smoke is left out/);
		});
	}

	// A large diff once made `git diff | grep -q` die of SIGPIPE under
	// pipefail, which read as "no source change".
	it('detects a source change in a large diff', () => {
		const files = Array.from({ length: 3000 }, (_, i) => `packages/core/src/generated/some-long-file-name-${i}.ts`);
		const r = select(repo(files));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ALL);
	});
});

describe('PR workflows', () => {
	const files = PR_WORKFLOWS.map((file) => {
		const yml = readFileSync(join(WORKFLOWS, file), 'utf8');
		return { file, parsed: parse(yml).jobs, jobs: jobsOf(yml) };
	});
	// Every job by id. An E2E job is in one file only (the first test checks);
	// the jobs that several files repeat are not E2E jobs.
	const parsed = Object.assign({}, ...files.map((f) => f.parsed));
	const jobs = Object.assign({}, ...files.map((f) => f.jobs));

	it('has one E2E job per name the script knows', () => {
		const e2eJobs = files
			.flatMap((f) => Object.keys(f.jobs))
			.filter((id) => id.startsWith('e2e-'))
			.map((id) => id.slice('e2e-'.length))
			.sort();
		assert.deepEqual(e2eJobs, ALL);
	});

	// An E2E job reads Detect Changes through `needs`, which only reaches a job
	// in its own workflow, so each PR workflow runs a copy. The copies must
	// stay the same, or the workflows would select different jobs.
	it('runs the same Detect Changes job in every PR workflow, and the selection nowhere else', () => {
		const selecting = readdirSync(WORKFLOWS)
			.filter((f) => /\.ya?ml$/.test(f))
			.filter((f) =>
				Object.values(parse(readFileSync(join(WORKFLOWS, f), 'utf8'))?.jobs ?? {}).some((job) =>
					(job?.steps ?? []).some((step) => String(step?.run ?? '').includes('scripts/ci/e2e-selection.sh')),
				),
			);
		assert.deepEqual(selecting.sort(), [...PR_WORKFLOWS].sort());
		const [first, ...rest] = files;
		assert.ok(first.parsed['detect-changes'], `${first.file} has no detect-changes job`);
		for (const { file, parsed: own } of rest) {
			assert.deepEqual(
				own['detect-changes'],
				first.parsed['detect-changes'],
				`${file}: detect-changes differs from ${first.file}`,
			);
		}
	});

	// While test-apps/vpc-smoke's tests are off, e2e-selection.sh skips E2E VPC
	// Smoke by reading the npm script the job runs, so the job must run its
	// tests through that script and nothing else. Once they are on, the job
	// deploys endpoints into BlocksTestVpc again, so it must then share one
	// concurrency group with every other job that deploys that VPC.
	it('runs the VPC smoke tests only through npm run test:e2e:sandbox:vpc while they are off, and in the shared VPC group once on', () => {
		// Ask the script, with this repo's package.json files.
		const real = {};
		for (const file of ['package.json', 'test-apps/vpc-smoke/package.json']) {
			const path = fileURLToPath(new URL(`../../${file}`, import.meta.url));
			if (existsSync(path)) real[file] = readFileSync(path, 'utf8');
		}
		if (select(repo(SOURCE, 'src', real)).e2e.includes('sandbox-vpc')) {
			assertOneTestVpcGroup(testVpcDeployers(WORKFLOWS));
			return;
		}
		const job = jobs['e2e-sandbox-vpc'];
		const message =
			"e2e-selection.sh skips this job while test-apps/vpc-smoke's tests are switched off " +
			'(its test:e2e:sandbox script only echoes). Switch the tests on in that script ' +
			'(and see the concurrency note on the job), not in the job.';
		assert.match(job, /^ {6}- name: E2E VPC Smoke\n {8}run: npm run test:e2e:sandbox:vpc\n/m, message);
		const code = job.split('\n').filter((line) => !line.trim().startsWith('#'));
		assert.deepEqual(
			code.filter((line) => /vpc-smoke|test:e2e/.test(line)),
			['        run: npm run test:e2e:sandbox:vpc'],
			message,
		);
	});

	it('finds the jobs that deploy BlocksTestVpc, with their concurrency groups', () => {
		const deployers = testVpcDeployers(WORKFLOWS);
		assert.ok(
			deployers.some(
				(d) =>
					d.job === 'pr-e2e.yml e2e-sandbox-vpc' && d.group === 'blocks-test-vpc-${{ needs.*.outputs.e2e-index }}',
			),
			JSON.stringify(deployers),
		);
	});

	it('flags BlocksTestVpc deployers that use different or no concurrency groups', () => {
		const dir = mkdtempSync(join(tmpdir(), 'e2e-vpc-groups-'));
		const job = (id, concurrency, deploy) =>
			`  ${id}:\n    runs-on: ubuntu-latest\n${concurrency}    steps:\n      - run: cd test-infra && npx cdk deploy ${deploy} --require-approval never\n`;
		const group = (g) => `    concurrency:\n      group: ${g}\n      cancel-in-progress: false\n`;
		writeFileSync(
			join(dir, 'a.yml'),
			`on: push\njobs:\n${job('smoke', group('blocks-test-vpc-${{ needs.detect-changes.outputs.e2e-index }}'), 'BlocksTestVpc')}` +
				job('other-vpc', group('unrelated'), 'BlocksComputeTestVpc BlocksTestVpcEndpoints'),
		);
		writeFileSync(
			join(dir, 'b.yml'),
			`on: push\njobs:\n${job('same-slot', group('blocks-test-vpc-${{ needs.e2e-slot.outputs.e2e-index }}'), 'BlocksTestVpc')}`,
		);
		const same = testVpcDeployers(dir);
		assert.deepEqual(
			same.map((d) => d.job),
			['a.yml smoke', 'b.yml same-slot'],
		);
		assertOneTestVpcGroup(same);

		writeFileSync(
			join(dir, 'c.yml'),
			`on: push\njobs:\n${job('endpoints', group('blocks-test-vpc-endpoints-${{ needs.e2e-slot.outputs.e2e-index }}'), 'BlocksTestVpc')}`,
		);
		assert.throws(() => assertOneTestVpcGroup(testVpcDeployers(dir)), /share one concurrency group/);

		writeFileSync(join(dir, 'c.yml'), `on: push\njobs:\n${job('ungrouped', '', 'BlocksTestVpc')}`);
		assert.throws(() => assertOneTestVpcGroup(testVpcDeployers(dir)), /share one concurrency group/);

		// A deploy split over lines, a commented job id and concurrency line, a
		// quoted group and cancel-in-progress first are all read the same way.
		writeFileSync(
			join(dir, 'c.yml'),
			[
				'on: push',
				'jobs:',
				'  Split-Job: # the endpoints job',
				'    runs-on: ubuntu-latest',
				'    concurrency: # one per account',
				'      cancel-in-progress: false',
				"      group: 'blocks-test-vpc-endpoints-${{ needs.e2e-slot.outputs.e2e-index }}'",
				'    steps:',
				'      - run: |',
				'          cd test-infra && npx cdk deploy \\',
				'            BlocksTestVpc --require-approval never',
				'',
			].join('\n'),
		);
		assert.deepEqual(
			testVpcDeployers(dir).find((d) => d.job === 'c.yml Split-Job'),
			{ job: 'c.yml Split-Job', group: 'blocks-test-vpc-endpoints-${{ needs.*.outputs.e2e-index }}' },
		);
		assert.throws(() => assertOneTestVpcGroup(testVpcDeployers(dir)), /share one concurrency group/);

		writeFileSync(
			join(dir, 'c.yml'),
			`on: push\njobs:\n${job('quoted', group('"blocks-test-vpc-${{ needs.detect-changes.outputs.e2e-index }}"'), 'BlocksTestVpc')}`,
		);
		assertOneTestVpcGroup(testVpcDeployers(dir));

		// A `#` inside a block-scalar script doesn't hide the deploy after it;
		// a trailing YAML comment is not part of the command; a flow mapping
		// gives its group, or none; a blank line ends a continuation; a shell
		// comment line between a continuation's parts is not a deploy.
		writeFileSync(
			join(dir, 'c.yml'),
			[
				'on: push',
				'jobs:',
				'  hashed:',
				'    concurrency: { cancel-in-progress: false }',
				'    steps:',
				'      - run: |',
				'          echo "step # 1" && npx cdk deploy BlocksTestVpc',
				'  flow:',
				"    concurrency: { group: 'blocks-test-vpc-${{ needs.e2e-slot.outputs.e2e-index }}', cancel-in-progress: false }",
				'    steps:',
				'      - run: npx cdk deploy BlocksTestVpc',
				'  commented:',
				'    steps:',
				'      - run: npx cdk deploy BlocksComputeTestVpc # not BlocksTestVpc',
				'  not-a-deploy:',
				'    steps:',
				'      - run: |',
				'          npx cdk deploy \\',
				'',
				'          echo BlocksTestVpc',
				'  comment-between:',
				'    steps:',
				'      - run: |',
				'          npx cdk deploy \\',
				'          # BlocksTestVpc',
				'          OtherStack',
				'',
			].join('\n'),
		);
		const deployers = testVpcDeployers(dir).filter((d) => d.job.startsWith('c.yml'));
		assert.deepEqual(deployers, [
			{ job: 'c.yml hashed', group: null },
			{ job: 'c.yml flow', group: 'blocks-test-vpc-${{ needs.*.outputs.e2e-index }}' },
		]);
	});

	// A job that a non-required E2E job needs (a shared build) must start
	// exactly when that job does: if it skipped, the E2E job would skip with
	// it (its if: has an implicit success()) instead of failing on a blocked
	// trailer.
	for (const { file, parsed: fileJobs } of files) {
		for (const [id, job] of Object.entries(fileJobs)) {
			if (!id.startsWith('e2e-') || REQUIRED.includes(id.slice('e2e-'.length))) continue;
			for (const need of [job.needs ?? []].flat().filter((n) => n !== 'detect-changes')) {
				it(`${file}: ${need}, which ${id} needs, starts exactly when ${id} does`, () => {
					assert.equal(fileJobs[need]?.if, job.if);
					// Its own needs could skip it while its if: matches.
					assert.deepEqual([fileJobs[need]?.needs ?? []].flat(), ['detect-changes']);
				});
			}
		}
	}

	for (const name of ALL) {
		it(`starts e2e-${name} from the run output and fails it first when blocked`, () => {
			const job = jobs[`e2e-${name}`];
			const run = `contains(fromJSON(needs.detect-changes.outputs.e2e-run), '${name}')`;
			// The required ones also start when Detect Changes didn't succeed, and
			// check that first; required-checks.test.mjs covers their if: and guard.
			if (REQUIRED.includes(name)) assert.ok(parsed[`e2e-${name}`].if?.includes(run));
			else
				assert.equal(
					parsed[`e2e-${name}`].if,
					`${run} && (github.event_name == 'merge_group' || github.event.pull_request.head.repo.full_name == github.repository)`,
				);
			const steps = job
				.slice(job.indexOf('    steps:\n'))
				.replace(
					/^( {4}steps:\n)(?: {6}#.*\n)* {6}- name: Check that Detect Changes succeeded\n[\s\S]*?\n\n/,
					'$1',
				);
			assert.match(
				steps,
				new RegExp(
					`^    steps:\\n      - name: Check the E2E trailer\\n        if: contains\\(fromJSON\\(needs\\.detect-changes\\.outputs\\.e2e-blocked\\), '${name}'\\)\\n`,
				),
			);
		});
	}
});

// With AWS_E2E_IN_MERGE_QUEUE on, a PR runs only the local E2E jobs: Detect
// Changes' event step drops the jobs that deploy to AWS from its outputs, and
// the merge queue runs them.
describe('Detect Changes event step', () => {
	const detect = parse(readFileSync(join(WORKFLOWS, PR_WORKFLOWS[0]), 'utf8')).jobs['detect-changes'];
	const step = detect.steps.find((s) => s.id === 'event');
	const LOCAL = ['templates', 'templates-windows'];

	/** Run the event step with the selection's outputs; returns its outputs. */
	function eventStep(event, inQueue, selection) {
		const dir = mkdtempSync(join(tmpdir(), 'e2e-event-'));
		const out = join(dir, 'out');
		writeFileSync(out, '');
		const r = spawnSync('bash', ['-e', '-c', step.run], {
			env: {
				PATH: process.env.PATH,
				GITHUB_OUTPUT: out,
				EVENT: event,
				IN_QUEUE: inQueue,
				E2E: JSON.stringify(selection.e2e),
				BLOCKED: JSON.stringify(selection.blocked),
				RUN: JSON.stringify(selection.run),
			},
			encoding: 'utf8',
		});
		assert.equal(r.status, 0, r.stderr);
		const outputs = readFileSync(out, 'utf8')
			.trim()
			.split('\n')
			.map((l) => [l.slice(0, l.indexOf('=')), JSON.parse(l.slice(l.indexOf('=') + 1))]);
		return { ...Object.fromEntries(outputs), stdout: r.stdout };
	}

	it('is the step the outputs come from', () => {
		assert.ok(step, 'no event step in detect-changes');
		for (const [output, name] of [
			['e2e', 'e2e'],
			['e2e-blocked', 'blocked'],
			['e2e-run', 'run'],
		]) {
			assert.equal(detect.outputs[output], `\${{ steps.event.outputs.${name} }}`);
		}
		assert.equal(step.env.IN_QUEUE, '${{ vars.AWS_E2E_IN_MERGE_QUEUE }}');
	});

	it('keeps the selection in the merge queue, and on a PR while the variable is off', () => {
		const selection = { e2e: ALL, blocked: ['sandbox'], run: ALL };
		for (const [event, inQueue] of [
			['merge_group', 'true'],
			['merge_group', ''],
			['pull_request', ''],
			['pull_request', 'false'],
		]) {
			const r = eventStep(event, inQueue, selection);
			assert.deepEqual([r.e2e, r.blocked, r.run], [ALL, ['sandbox'], ALL], `${event} ${inQueue}`);
		}
	});

	it('keeps only the local jobs of a PR once the variable is on, and says so', () => {
		const r = eventStep('pull_request', 'true', { e2e: ALL, blocked: ['templates', 'sandbox'], run: ALL });
		assert.deepEqual([r.e2e, r.blocked, r.run], [LOCAL, ['templates'], LOCAL]);
		assert.match(r.stdout, /::notice::The E2E jobs that deploy to AWS run in the merge queue/);
	});

	it('says nothing when the PR calls for no AWS E2E job', () => {
		const r = eventStep('pull_request', 'true', { e2e: LOCAL, blocked: [], run: LOCAL });
		assert.deepEqual(r.run, LOCAL);
		assert.doesNotMatch(r.stdout, /::notice::/);
	});

	it('runs every PR workflow in the merge queue', () => {
		for (const file of PR_WORKFLOWS) {
			const on = parse(readFileSync(join(WORKFLOWS, file), 'utf8')).on;
			assert.deepEqual(on.merge_group, { types: ['checks_requested'] }, file);
		}
	});
});

// In the merge queue HEAD is the merge group's commit: one squash commit per
// PR on top of the base, with no trailer. The trailers come from the PRs' head
// commits on origin (refs/pull/<n>/head), and only add jobs.
describe('e2e-selection.sh in the merge queue', () => {
	/**
	 * A repo with an origin whose refs/pull/<n>/head is a commit with message
	 * `prs[n].message` and files `prs[n].files`, and a checkout of the merge
	 * group: one squash commit "<title> (#<n>)" per PR, in key order, on top of
	 * main. `own` is the PR the merge group was queued for (the last by default).
	 */
	function queueRepo(prs, own = Object.keys(prs).at(-1)) {
		const origin = mkdtempSync(join(tmpdir(), 'e2e-queue-origin-'));
		git(origin, 'init', '-q', '-b', 'main');
		writeFileSync(join(origin, 'README.md'), 'base\n');
		git(origin, 'add', '.');
		git(origin, 'commit', '-q', '-m', 'base');
		for (const [n, pr] of Object.entries(prs)) {
			git(origin, 'checkout', '-q', '-b', `pr-${n}`, 'main');
			for (const file of pr.files) {
				mkdirSync(join(origin, file, '..'), { recursive: true });
				writeFileSync(join(origin, file), `${file} ${n}\n`);
			}
			writeFileSync(join(origin, '.msg'), pr.message ?? `change ${n}`);
			git(origin, 'add', '--', ...pr.files);
			git(origin, 'commit', '-q', '-F', '.msg');
			git(origin, 'update-ref', `refs/pull/${n}/head`, 'HEAD');
		}
		git(origin, 'checkout', '-q', 'main');
		const dir = mkdtempSync(join(tmpdir(), 'e2e-queue-'));
		git(dir, 'clone', '-q', origin, '.');
		const base = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
		for (const [n, pr] of Object.entries(prs)) {
			for (const file of pr.files) {
				mkdirSync(join(dir, file, '..'), { recursive: true });
				writeFileSync(join(dir, file), `${file} ${n}\n`);
			}
			git(dir, 'add', '--', ...pr.files);
			git(dir, 'commit', '-q', '-m', `PR title ${n} (#${n})`);
		}
		return { dir, base, ref: `refs/heads/gh-readonly-queue/main/pr-${own}-${'a'.repeat(40)}` };
	}

	function selectQueue({ dir, base, ref }) {
		const output = join(dir, '.git', 'output');
		writeFileSync(output, '');
		const r = spawnSync('bash', [SCRIPT, base], {
			cwd: dir,
			env: {
				...GIT_ENV,
				GITHUB_OUTPUT: output,
				GITHUB_STEP_SUMMARY: join(dir, '.git', 'summary'),
				E2E_ACCOUNT: '1',
				MERGE_GROUP_REF: ref,
			},
			encoding: 'utf8',
		});
		const out = Object.fromEntries(
			readFileSync(output, 'utf8')
				.split('\n')
				.filter(Boolean)
				.map((line) => [line.slice(0, line.indexOf('=')), JSON.parse(line.slice(line.indexOf('=') + 1))]),
		);
		return { status: r.status, stdout: r.stdout, ...out };
	}

	it('runs no job for a CI-only merge group without trailers', () => {
		const r = selectQueue(queueRepo({ 12: { files: ['scripts/ci/x.sh'] } }));
		assert.equal(r.status, 0, r.stdout);
		assert.deepEqual([r.e2e, r.blocked, r.run], [[], [], []]);
	});

	it('runs every job when a PR ahead in the group changes packages/', () => {
		const r = selectQueue(queueRepo({ 11: { files: ['packages/a.ts'] }, 12: { files: ['scripts/ci/x.sh'] } }));
		assert.equal(r.status, 0, r.stdout);
		assert.deepEqual(r.e2e, ALL);
		assert.deepEqual(r.blocked, []);
	});

	it("adds the jobs named in each PR's head commit trailer", () => {
		const r = selectQueue(
			queueRepo({
				11: { files: ['scripts/ci/a.sh'], message: 'a\n\nE2E: hosting' },
				12: { files: ['.github/b.yml'], message: 'b\n\nE2E: Sandbox, telemetry' },
			}),
		);
		assert.equal(r.status, 0, r.stdout);
		assert.deepEqual(r.e2e, ['hosting', 'sandbox', 'telemetry']);
		assert.match(r.stdout, /E2E trailer on the head commit of #11: hosting/);
		assert.match(r.stdout, /E2E trailer on the head commit of #12: Sandbox, telemetry/);
	});

	it("doesn't let a trailer leave out a job the changes call for", () => {
		const r = selectQueue(queueRepo({ 12: { files: ['packages/a.ts'], message: 'a\n\nE2E: sandbox' } }));
		assert.equal(r.status, 0, r.stdout);
		assert.deepEqual([r.e2e, r.blocked], [ALL, []]);
	});

	it('runs every job for an unknown job name', () => {
		const r = selectQueue(queueRepo({ 12: { files: ['scripts/ci/a.sh'], message: 'a\n\nE2E: sandbx' } }));
		assert.equal(r.status, 0, r.stdout);
		assert.deepEqual(r.e2e, ALL);
		assert.match(r.stdout, /::warning::Unknown E2E job 'sandbx'/);
	});

	it('finds the queued PR from the ref when its squash commit has no number', () => {
		const repo = queueRepo({ 12: { files: ['scripts/ci/a.sh'], message: 'a\n\nE2E: production' } });
		git(repo.dir, 'commit', '-q', '--amend', '-m', 'no number');
		const r = selectQueue(repo);
		assert.equal(r.status, 0, r.stdout);
		assert.deepEqual(r.e2e, ['production']);
	});

	it('fails when it finds no PR, or a PR head is missing', () => {
		const repo = queueRepo({ 12: { files: ['scripts/ci/a.sh'] } });
		git(repo.dir, 'commit', '-q', '--amend', '-m', 'no number');
		assert.equal(selectQueue({ ...repo, ref: 'refs/heads/other' }).status, 1);
		assert.notEqual(selectQueue({ ...repo, ref: repo.ref.replace('pr-12-', 'pr-99-') }).status, 0);
	});
});

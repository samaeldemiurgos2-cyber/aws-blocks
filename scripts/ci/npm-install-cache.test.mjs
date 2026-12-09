// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Checks the node_modules cache in .github/actions/npm-install against the
// lockfile. A workspace whose package.json is not in the key gets a cache hit
// after its manifest changes, which skips the manifest check npm ci makes; a
// node_modules directory not in the paths is missing after a hit. Both stay
// green in CI until a job needs that workspace.
//
// Run: node --test scripts/ci/npm-install-cache.test.mjs

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const action = parse(readFileSync(`${ROOT}.github/actions/npm-install/action.yml`, 'utf8'));
const lock = JSON.parse(readFileSync(`${ROOT}package-lock.json`, 'utf8'));

const restore = action.runs.steps.find((step) => step.id === 'restore');
const save = action.runs.steps.find((step) => String(step.uses).startsWith('actions/cache/save@'));
const lines = (text) =>
	String(text)
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
const hashed = [...restore.with.key.matchAll(/hashFiles\(([^)]*)\)/g)].flatMap((m) =>
	[...m[1].matchAll(/'([^']+)'/g)].map((q) => q[1]),
);
const paths = lines(restore.with.path);

// `*` matches one path segment, as in hashFiles and actions/cache.
function matches(glob, path) {
	const source = glob
		.split('*')
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
		.join('[^/]+');
	return new RegExp(`^${source}$`).test(path);
}
const covered = (globs, path) => globs.some((glob) => matches(glob, path));

// Workspace directories: lockfile entries outside node_modules, the root excluded.
const workspaces = Object.keys(lock.packages).filter((key) => key !== '' && !key.includes('node_modules/'));
// Every directory npm ci creates a node_modules in: the part of a lockfile
// entry before its first node_modules/.
const nodeModulesDirs = [
	...new Set(
		Object.keys(lock.packages)
			.filter((key) => key.includes('node_modules/'))
			.map((key) => `${key.slice(0, key.indexOf('node_modules/'))}node_modules`),
	),
];

describe('npm-install node_modules cache', () => {
	it('finds the workspaces and node_modules directories', () => {
		assert.ok(workspaces.length > 10, `only ${workspaces.length} workspaces in the lockfile`);
		assert.ok(nodeModulesDirs.includes('node_modules'));
	});

	it('hashes the lockfile, the npm config and the root manifest', () => {
		for (const file of ['package-lock.json', '.npmrc', 'package.json']) assert.ok(hashed.includes(file), file);
	});

	it("hashes every workspace's package.json", () => {
		const missing = workspaces.filter((dir) => !covered(hashed, `${dir}/package.json`));
		assert.deepEqual(missing, [], 'add these workspaces to the hashFiles patterns of the key');
	});

	it('caches every node_modules directory npm ci creates', () => {
		const missing = nodeModulesDirs.filter((dir) => !covered(paths, dir));
		assert.deepEqual(missing, [], 'add these directories to both path lists');
	});

	it('keys on the runner OS, CPU and the resolved Node version', () => {
		for (const part of ['runner.os', 'runner.arch', 'steps.node.outputs.node-version'])
			assert.ok(restore.with.key.includes(part), `the key has no ${part}`);
		// steps.node is setup-node, and it runs first: otherwise the expression is
		// empty and the key silently drops the Node version.
		const steps = action.runs.steps;
		const node = steps.findIndex((s) => s.id === 'node' && String(s.uses).startsWith('actions/setup-node@'));
		assert.ok(node >= 0 && node < steps.indexOf(restore), 'setup-node (id: node) must run before the restore');
	});

	// PR runs read entries main saved, and the jobs that restore them hold AWS
	// credentials, so only the workflow that saves on main may pass `save`, with
	// any value (an expression or 'TRUE' would still save), from any workflow or
	// composite action.
	it('is saved only by node-modules-cache.yml', () => {
		const files = [
			...readdirSync(`${ROOT}.github/workflows/`)
				.filter((file) => /\.ya?ml$/.test(file))
				.map((file) => `.github/workflows/${file}`),
			...readdirSync(`${ROOT}.github/actions/`)
				.filter((dir) => dir !== 'npm-install')
				.map((dir) => `.github/actions/${dir}/action.yml`),
		];
		const savers = files.filter((file) => {
			const doc = parse(readFileSync(ROOT + file, 'utf8'));
			const jobSteps = Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? []);
			const steps = [...jobSteps, ...(doc.runs?.steps ?? [])];
			const saves = (step) => String(step.uses).includes('actions/npm-install') && step.with?.save !== undefined;
			return steps.some(saves);
		});
		assert.deepEqual(savers, ['.github/workflows/node-modules-cache.yml']);
	});

	it('is saved only on main', () => {
		const doc = parse(readFileSync(`${ROOT}.github/workflows/node-modules-cache.yml`, 'utf8'));
		assert.deepEqual(Object.keys(doc.on).sort(), ['push', 'schedule', 'workflow_dispatch']);
		assert.deepEqual(doc.on.push.branches, ['main']);
		for (const job of Object.values(doc.jobs)) assert.equal(job.if, "github.ref == 'refs/heads/main'");
	});

	it('saves the same paths it restores', () => {
		assert.ok(save, 'no actions/cache/save step');
		assert.deepEqual(lines(save.with.path), paths);
		assert.equal(save.with.key, '${{ steps.restore.outputs.cache-primary-key }}');
	});
});

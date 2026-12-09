// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Runs the "Pack the build output" step of .github/actions/save-build, then
// restore-build's "Unpack the build output", in scratch directories with the
// tar the job runs on (Local Build and Checks runs this on ubuntu-latest, whose
// GNU tar refuses options it ignores). zstd is shimmed to `cat` when it is not
// installed, so the test also runs locally.
//
// Run: node --test scripts/ci/save-build.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ACTIONS = fileURLToPath(new URL('../../.github/actions/', import.meta.url));
const step = (action, name) =>
	parse(readFileSync(join(ACTIONS, action, 'action.yml'), 'utf8')).runs.steps.find((s) => s.name === name);
const pack = step('save-build', 'Pack the build output');
const unpack = step('restore-build', 'Unpack the build output');

describe('save-build and restore-build steps', () => {
	it('run in bash, as this test runs them', () => {
		assert.equal(pack.shell, 'bash');
		assert.equal(unpack.shell, 'bash');
	});
});
// The scratch repositories ignore the developer's git config (signing, hooks).
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const dirs = [];
after(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repo() {
	const dir = mkdtempSync(join(tmpdir(), 'save-build-'));
	dirs.push(dir);
	const git = (...args) =>
		assert.equal(spawnSync('git', args, { cwd: dir, env: GIT_ENV }).status, 0, `git ${args.join(' ')}`);
	git('init', '-q');
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'test');
	mkdirSync(join(dir, 'packages/a/src'), { recursive: true });
	writeFileSync(join(dir, 'packages/a/src/index.ts'), 'export {};\n');
	writeFileSync(join(dir, 'packages/a/package.json'), '{}\n');
	git('add', '.');
	git('commit', '-qm', 'init');
	return dir;
}

function run(dir) {
	const temp = mkdtempSync(join(tmpdir(), 'save-build-temp-'));
	dirs.push(temp);
	const bin = join(temp, 'bin');
	mkdirSync(bin);
	const hasZstd = spawnSync('sh', ['-c', 'command -v zstd']).status === 0;
	if (!hasZstd) {
		// zstd -dc FILE: write FILE to stdout; zstd ... -o FILE: write stdin to FILE.
		writeFileSync(
			join(bin, 'zstd'),
			[
				'#!/bin/sh',
				'out=; dc=; in=',
				'while [ $# -gt 0 ]; do',
				'  case $1 in -o) out=$2; shift ;; -d*c*|-c*d*) dc=1 ;; -*) ;; *) in=$1 ;; esac; shift',
				'done',
				'if [ -n "$dc" ]; then cat "$in"; else cat > "$out"; fi',
				'',
			].join('\n'),
		);
		chmodSync(join(bin, 'zstd'), 0o755);
	}
	const env = { ...GIT_ENV, RUNNER_TEMP: temp, PATH: `${bin}:${process.env.PATH}` };
	const r = spawnSync('bash', ['-c', pack.run], { cwd: dir, encoding: 'utf8', env });
	const archive = join(temp, 'build-output.tar.zst');
	const list = () => {
		const cmd = 'set -o pipefail; zstd -dc "$1" | tar -tf -';
		const l = spawnSync('bash', ['-c', cmd, '_', archive], { encoding: 'utf8', env });
		assert.equal(l.status, 0, l.stderr);
		return l.stdout.split('\n').filter(Boolean).sort();
	};
	// restore-build's own unpack step, into a fresh checkout-like directory.
	const restore = () => {
		const into = mkdtempSync(join(tmpdir(), 'save-build-restore-'));
		dirs.push(into);
		mkdirSync(join(temp, 'build-output'), { recursive: true });
		writeFileSync(join(temp, 'build-output', 'build-output.tar.zst'), readFileSync(archive));
		const u = spawnSync('bash', ['-eo', 'pipefail', '-c', unpack.run], { cwd: into, encoding: 'utf8', env });
		assert.equal(u.status, 0, u.stderr);
		return into;
	};
	return { ...r, list, restore };
}

describe('save-build pack step', () => {
	it('packs the untracked build output and leaves node_modules out at any depth', () => {
		const dir = repo();
		mkdirSync(join(dir, 'packages/a/dist/bin'), { recursive: true });
		writeFileSync(join(dir, 'packages/a/dist/index.js'), 'x\n');
		writeFileSync(join(dir, 'packages/a/dist/bin/cli.js'), '#!/usr/bin/env node\n');
		chmodSync(join(dir, 'packages/a/dist/bin/cli.js'), 0o755);
		mkdirSync(join(dir, 'packages/a/dist/node_modules/x'), { recursive: true });
		writeFileSync(join(dir, 'packages/a/dist/node_modules/x/i.js'), 'x\n');
		mkdirSync(join(dir, 'node_modules/y'), { recursive: true });
		writeFileSync(join(dir, 'node_modules/y/i.js'), 'y\n');
		mkdirSync(join(dir, 'packages/a/node_modules/z'), { recursive: true });
		writeFileSync(join(dir, 'packages/a/node_modules/z/i.js'), 'z\n');
		const r = run(dir);
		assert.equal(r.status, 0, r.stderr);
		const files = r.list().filter((f) => !f.endsWith('/'));
		assert.deepEqual(files, ['packages/a/dist/bin/cli.js', 'packages/a/dist/index.js']);
		const into = r.restore();
		assert.equal(readFileSync(join(into, 'packages/a/dist/index.js'), 'utf8'), 'x\n');
		const mode = statSync(join(into, 'packages/a/dist/bin/cli.js')).mode;
		assert.equal(mode & 0o100, 0o100, 'the bin stays executable');
	});

	it('fails when the build changed a tracked file', () => {
		const dir = repo();
		mkdirSync(join(dir, 'packages/a/dist'), { recursive: true });
		writeFileSync(join(dir, 'packages/a/dist/index.js'), 'x\n');
		writeFileSync(join(dir, 'packages/a/src/index.ts'), 'export const changed = 1;\n');
		const r = run(dir);
		assert.notEqual(r.status, 0);
		assert.match(r.stdout, /changed tracked files/);
	});

	it('fails when there is nothing to ship', () => {
		const dir = repo();
		const r = run(dir);
		assert.notEqual(r.status, 0);
		assert.match(r.stdout, /nothing to ship/);
	});
});

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./test-unit.mjs', import.meta.url));

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), 'test-unit-runner-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir };
	for (const key of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_V8_COVERAGE', 'NODE_OPTIONS']) {
		delete env[key];
	}
	env.npm_execpath = join(dir, 'npm.mjs');
	return { dir, env };
}

test('direct invocation points to the npm scripts before creating a cache', (t) => {
	const { dir, env } = fixture(t);
	delete env.npm_execpath;
	// Trying to create a private cache here would fail before the usage message.
	env.TMP = env.TEMP = env.TMPDIR = join(dir, 'missing');
	const result = spawnSync(process.execPath, [runner], { env, encoding: 'utf8' });
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /npm run test:unit/);
	assert.match(result.stderr, /npm test/);
});

test('runs the workspace command and only removes its own cache on success or failure', (t) => {
	const { dir, env } = fixture(t);
	writeFileSync(
		env.npm_execpath,
		`
		console.log(JSON.stringify({args: process.argv.slice(2), cache: process.env.NODE_COMPILE_CACHE}));
		process.exitCode = Number(process.env.FIXTURE_STATUS);
	`,
	);
	const run = (extra, status = 0) => {
		const result = spawnSync(process.execPath, [runner, '--', '--test-only'], {
			env: { ...env, ...extra, FIXTURE_STATUS: String(status) },
			encoding: 'utf8',
		});
		assert.equal(result.status, status, result.stderr);
		const { args, cache } = JSON.parse(result.stdout);
		assert.deepEqual(args, ['run', 'test', '--workspaces', '--', '--test-only']);
		return cache;
	};
	const userCache = join(dir, 'user-cache');
	const sentinel = join(userCache, 'keep-me');
	mkdirSync(userCache);
	writeFileSync(sentinel, 'original contents');
	for (const status of [0, 19]) {
		const cache = run({}, status);
		assert.ok(cache);
		assert.equal(existsSync(cache), false);
		assert.equal(run({ NODE_COMPILE_CACHE: userCache }, status), userCache);
		assert.equal(readFileSync(sentinel, 'utf8'), 'original contents');
	}
	assert.equal(run({ NODE_DISABLE_COMPILE_CACHE: '1' }), undefined);
	assert.equal(run({ NODE_V8_COVERAGE: join(dir, 'coverage') }), undefined);
});

test('propagates a signal that terminated npm after cleaning its cache', {
	skip: process.platform === 'win32',
}, (t) => {
	const { env } = fixture(t);
	writeFileSync(
		env.npm_execpath,
		`
		import { writeSync } from 'node:fs';
		writeSync(1, process.env.NODE_COMPILE_CACHE);
		process.kill(process.pid, 'SIGTERM');
	`,
	);
	const result = spawnSync(process.execPath, [runner], { env, encoding: 'utf8' });
	assert.equal(result.signal, 'SIGTERM', result.stderr);
	assert.ok(result.stdout);
	assert.equal(existsSync(result.stdout), false);
});

for (const target of ['PID', 'group']) {
	test(`SIGINT to the wrapper ${target} stops the workspace tree and cleans its cache`, {
		skip: process.platform === 'win32',
		timeout: 10_000,
	}, async (t) => {
		const { dir, env } = fixture(t);
		const stopped = join(dir, 'workspace-signal');
		// Block npm in a workspace subprocess. Record signal delivery there, not
		// just npm's exit: killing npm alone could orphan a whole workspace suite.
		const workspace = `
			process.on('SIGINT', (signal) => {
				require('node:fs').writeFileSync(${JSON.stringify(stopped)}, signal);
				process.exit(0);
			});
			process.stdin.resume();
			process.stdout.write(process.env.NODE_COMPILE_CACHE);
		`;
		writeFileSync(
			env.npm_execpath,
			`
			import { execFileSync } from 'node:child_process';
			execFileSync(process.execPath, ['-e', ${JSON.stringify(workspace)}], { stdio: 'inherit' });
		`,
		);
		const wrapper = spawn(process.execPath, [runner], { env, detached: true, stdio: 'pipe' });
		t.after(() => {
			wrapper.stdin.end(); // Release a surviving workspace even if the test fails.
			wrapper.kill('SIGKILL');
		});
		const closed = once(wrapper, 'close');
		const [ready] = await once(wrapper.stdout, 'data');
		const cache = ready.toString();
		assert.ok(existsSync(cache));
		assert.ok(wrapper.pid > 1);
		// detached above: this group belongs to the fixture, never the test shell.
		process.kill(target === 'group' ? -wrapper.pid : wrapper.pid, 'SIGINT');
		const [code, signal] = await closed;
		assert.equal(signal, 'SIGINT', `code=${code}`);
		assert.equal(readFileSync(stopped, 'utf8'), 'SIGINT');
		assert.equal(existsSync(cache), false);
	});
}

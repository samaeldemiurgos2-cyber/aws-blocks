// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const runner = join(__dirname, 'run-unit.cjs');

function runnerEnv(extra) {
	const env = { ...process.env };
	for (const key of [
		'NODE_TEST_CONTEXT',
		'UPDATE_MIGRATE_FIXTURES',
		'BLOCKS_NATIVE_SHAPE_SPEC',
		'CDK_OUTDIR',
		'CDK_PERF_COUNTERS_FILE',
	]) {
		delete env[key];
	}
	return { ...env, ...extra };
}

function run(root, file, extra) {
	return spawnSync(process.execPath, [runner, '--test', file], {
		cwd: root,
		env: runnerEnv(extra),
		encoding: 'utf8',
	});
}

test('test files and their children use private working directories before module evaluation', (t) => {
	// process.cwd() reports the resolved path, so compare against it when TMPDIR is a symlink.
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'auth-test-runner-')));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const name of ['first', 'second']) {
		writeFileSync(
			join(root, `${name}.test.cjs`),
			`
			const { execFileSync } = require('node:child_process');
			const { writeFileSync } = require('node:fs');
			const { join } = require('node:path');
			const preload = ${JSON.stringify(runner)};
			const args = ['--require', preload, '-p', 'process.cwd()'];
			const child = execFileSync(process.execPath, args, { encoding: 'utf8' }).trim();
			writeFileSync(join(__dirname, '${name}.json'), JSON.stringify([process.cwd(), child]));
			require('node:test').test('fixture', () => {
				if (process.env.FIXTURE_FAIL && '${name}' === 'second') {
					throw new Error('intentional fixture failure');
				}
			});
			`,
		);
	}
	const result = run(root, '*.test.cjs');
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const dirs = ['first', 'second'].map((name) => {
		const [cwd, child] = JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8'));
		assert.equal(child, cwd);
		assert.notEqual(cwd, root);
		return cwd;
	});
	assert.notEqual(dirs[0], dirs[1]);
	assert.deepEqual(readdirSync(join(root, 'temp')), []);
	const failure = run(root, '*.test.cjs', { FIXTURE_FAIL: '1' });
	assert.notEqual(failure.status, 0);
	assert.match(failure.stdout, /intentional fixture failure/);
	assert.deepEqual(readdirSync(join(root, 'temp')), []);
	const serial = run(root, '*.test.cjs', { UPDATE_MIGRATE_FIXTURES: '1' });
	assert.equal(serial.status, 0, serial.stdout + serial.stderr);
	for (const name of ['first', 'second']) {
		assert.deepEqual(JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8')), [root, root]);
	}
});

for (const target of ['group', 'runner']) {
	const options = { skip: process.platform === 'win32', timeout: 10_000 };
	test(`SIGINT to the ${target} stops the tests and cleans their working directories`, options, async (t) => {
		const root = mkdtempSync(join(tmpdir(), 'auth-test-runner-'));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		// The worker blocks in a subprocess, as it would during synth. Its connection
		// tells us when the whole tree is running and when the subprocess is gone.
		const server = createServer();
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		t.after(() => server.close());
		const connect = `require('node:net').connect(${server.address().port}, '127.0.0.1')`;
		writeFileSync(
			join(root, 'wait.test.cjs'),
			`require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(connect)}]);`,
		);
		const ready = once(server, 'connection');
		const child = spawn(process.execPath, [runner, '--test', 'wait.test.cjs'], {
			cwd: root,
			env: runnerEnv(),
			detached: target === 'group', // Only address a group led by this fixture.
			stdio: 'ignore',
		});
		t.after(() => child.kill('SIGKILL'));
		const exit = once(child, 'exit');
		const [socket] = await ready;
		t.after(() => socket.destroy()); // Also releases the fixture if an assertion fails.
		const stopped = once(socket, 'close');
		assert.ok(child.pid > 1);
		process.kill(target === 'group' ? -child.pid : child.pid, 'SIGINT');
		const [code, signal] = await exit;
		assert.ok(signal === 'SIGINT' || code === 130, `code=${code}, signal=${signal}`);
		assert.deepEqual(readdirSync(join(root, 'temp')), []);
		await stopped;
	});
}

test('synth children keep relative outputs in dist for serial runs and in the file cwd for isolated runs', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'auth-test-runner-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const mode of [{ CDK_OUTDIR: 'cdk.out' }, {}]) {
		const result = run(root, join(__dirname, 'synth-cwd.fixture.mjs'), { BB_AUTH_UNIT_FILE_DIR: root, ...mode });
		assert.equal(result.status, 0, result.stdout + result.stderr);
	}
});

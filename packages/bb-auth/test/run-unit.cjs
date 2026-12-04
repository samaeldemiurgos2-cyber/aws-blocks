// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Keep node:test in charge of discovery, process isolation, reporting and exit status.
// Each file gets its own cwd because mock-data cleanup removes the entire local store.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const { availableParallelism, constants } = require('node:os');
const { join, resolve } = require('node:path');

async function run() {
	// These modes write persistent/shared outputs. Keep their original cwd and ordering.
	const serial =
		process.env.UPDATE_MIGRATE_FIXTURES === '1' ||
		process.env.BLOCKS_NATIVE_SHAPE_SPEC ||
		process.env.CDK_OUTDIR ||
		process.env.CDK_PERF_COUNTERS_FILE;
	const parent = resolve('temp');
	let dir;
	let child;
	let interrupted;
	// For a signal sent just to this wrapper, killing only node:test can orphan a
	// worker's synth subprocess. Give the whole test tree one private POSIX group.
	// On Windows keep the shared console: Ctrl+C is delivered to every attached process.
	const privateGroup = process.platform !== 'win32';
	const signals = privateGroup ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGBREAK'];
	function interrupt(signal) {
		interrupted = 128 + constants.signals[signal];
		if (privateGroup && child?.pid > 1) {
			try {
				process.kill(-child.pid, signal);
			} catch (error) {
				if (error.code !== 'ESRCH') throw error; // The tests may have just exited.
			}
		}
	}
	for (const signal of signals) process.on(signal, interrupt);
	try {
		if (!serial) {
			mkdirSync(parent, { recursive: true });
			dir = mkdtempSync(join(parent, 'auth-unit-'));
		}
		// CDK synth and TypeScript checks can each need a large heap. Do not start a worker per CPU.
		const concurrency = dir ? Math.min(2, availableParallelism()) : 1;
		const flags = [...(dir ? ['--require', __filename] : []), `--test-concurrency=${concurrency}`];
		child = spawn(process.execPath, [...flags, ...process.argv.slice(2)], {
			stdio: 'inherit',
			detached: privateGroup,
			// Only this run's preload may designate a private file cwd, even for a nested runner.
			env: { ...process.env, BB_AUTH_UNIT_DIR: dir, BB_AUTH_UNIT_FILE_DIR: undefined },
		});
		const [code] = await once(child, 'exit');
		process.exitCode = interrupted ?? code ?? 1;
	} finally {
		if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		for (const signal of signals) process.off(signal, interrupt);
	}
}

if (require.main === module) {
	run().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
} else if (!process.execArgv.includes('--test')) {
	// --require runs before the test module and its imports. The coordinator must
	// keep its cwd to expand the original globs; only file processes change cwd.
	const dir = process.env.BB_AUTH_UNIT_DIR;
	if (dir) {
		process.chdir(mkdtempSync(join(dir, 'file-')));
		process.env.BB_AUTH_UNIT_FILE_DIR = process.cwd();
		delete process.env.BB_AUTH_UNIT_DIR;
	}
}

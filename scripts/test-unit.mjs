// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';

async function run() {
	const env = { ...process.env };
	if (!env.npm_execpath) {
		console.error('Run the unit suite with npm run test:unit or npm test.');
		process.exitCode = 1;
		return;
	}

	const args = ['run', 'test', '--workspaces', ...process.argv.slice(2)];
	const coverage =
		env.NODE_V8_COVERAGE ||
		env.NODE_OPTIONS?.includes('test-coverage') ||
		args.includes('--experimental-test-coverage');
	let cache;
	let child;
	let interrupted;
	// Forward even a PID-only interrupt to npm and its workspace subprocesses.
	// On Windows keep the shared console, which delivers Ctrl-C to attached processes.
	const privateGroup = process.platform !== 'win32';
	const signals = privateGroup ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGBREAK'];
	function interrupt(signal) {
		interrupted ??= signal;
		if (privateGroup && child?.pid > 1) {
			try {
				process.kill(-child.pid, signal); // Only the group created by detached below.
			} catch (error) {
				if (error.code !== 'ESRCH') throw error; // npm may have just exited.
			}
		}
	}
	for (const signal of signals) process.on(signal, interrupt);
	// aws-cdk-lib validates every synthesized template unless this is 'false'. No unit
	// test reads its report, and it takes a quarter to a half of a synth test's CPU time.
	env.CDK_VALIDATION ??= 'false';
	try {
		// Share compiled bytecode within this run, never module state or test results.
		if (!coverage && env.NODE_COMPILE_CACHE === undefined && !env.NODE_DISABLE_COMPILE_CACHE) {
			cache = mkdtempSync(join(tmpdir(), 'cdk-blocks-unit-'));
			env.NODE_COMPILE_CACHE = cache;
		}
		child = spawn(process.execPath, [env.npm_execpath, ...args], { env, stdio: 'inherit', detached: privateGroup });
		const [code, signal] = await once(child, 'exit');
		interrupted ??= signal;
		process.exitCode = code ?? 1;
	} finally {
		if (cache) rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
		for (const signal of signals) process.off(signal, interrupt);
	}
	if (interrupted) {
		process.exitCode = 128 + constants.signals[interrupted];
		if (privateGroup) process.kill(process.pid, interrupted);
	}
}

await run();

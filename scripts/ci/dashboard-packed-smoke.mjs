// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Smoke check of the published dashboard, run by templates-e2e.mjs against the
// scaffolded `default` app once `@aws-cdk-blocks/admin-ui` is installed in it
// from the local registry.
//
// The package publishes a prebuilt `.next`, and a build that works in the
// monorepo can still depend on something npm does not pack. `next build` once
// loaded `typescript` under a hashed name, through a symlink in
// `.next/node_modules` that resolved in the workspace and was missing from the
// tarball, so every `/api/v1/*` route of an installed dashboard answered 500.
// The package's unit tests run the compiled server modules in plain Node and
// never load `.next`, so only an install from a registry shows it.
//
// The dashboard is started with the launch command of the package README, and
// the API is called the way the SPA calls it: with the session token the
// launcher prints in the URL fragment. Port 4530, so a developer's 4400 is
// never touched.

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { isWin, killTree } from './_proc.mjs';

const PORT = 4530;
const LAUNCH = `import { dashboard } from 'aws-cdk-blocks/scripts'; await dashboard({ open: false, port: ${PORT} });`;

/**
 * Start the dashboard installed in `app` and check that its API answers; throws
 * on the first failure, with the launcher's output.
 *
 * The launcher is in `children` while it runs, so a caller that is interrupted
 * reaps it with its other children: it is detached, and would otherwise outlive
 * the caller and keep the port.
 */
export async function checkPackedDashboard({ app, env, children }) {
	// Detached on POSIX so killTree can signal the group, as startRegistry does.
	const child = spawn(process.execPath, ['--input-type=module', '-e', LAUNCH], {
		cwd: app,
		env,
		stdio: ['ignore', 'pipe', 'pipe'],
		detached: !isWin,
		windowsHide: true,
	});
	children.push(child);
	let output = '';
	for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
	const fail = (message) => {
		throw new Error(`packed dashboard: ${message}\n--- launcher output ---\n${output}`);
	};

	try {
		// The whole line, so a token split across two chunks is not read short.
		const printedToken = () => /#token=([0-9a-f]+)\r?\n/.exec(output)?.[1];
		const deadline = Date.now() + 120_000;
		while (!printedToken()) {
			if (child.exitCode !== null || child.signalCode !== null)
				fail(`the launcher exited (${child.exitCode ?? child.signalCode}) before printing the dashboard URL`);
			if (Date.now() > deadline) fail('the launcher did not print the dashboard URL within 120 s');
			await sleep(250);
		}
		const token = printedToken();

		const get = async (path) => {
			const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
				headers: { authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(60_000),
			});
			const body = await res.text();
			if (res.status !== 200) fail(`GET ${path} answered ${res.status}: ${body.slice(0, 500)}`);
			console.log(`  ✓ GET ${path} answered 200`);
			return JSON.parse(body);
		};

		await get('/api/v1/meta');
		// The block inventory is read from the app's sources with the TypeScript
		// compiler, so an empty one means the compiler did not run on the scaffold.
		const { blocks } = await get('/api/v1/blocks');
		if (!Array.isArray(blocks) || blocks.length === 0) fail('GET /api/v1/blocks found no block in the scaffolded app');
		console.log(`  ✓ the dashboard found ${blocks.length} blocks in the scaffolded app`);
	} finally {
		killTree(child.pid);
		children.splice(children.indexOf(child), 1);
	}
}

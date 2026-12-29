// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs `next build`, unless `.next` was already built from the same inputs:
 * every file of this package except its Markdown and `next-env.d.ts`, the
 * installed dependency tree, the Node version and the environment variables
 * Next.js reads. `next build` and `next dev` each write their own
 * `next-env.d.ts`, whatever it held before.
 *
 * Other workspace packages are not inputs. Only a test imports one, and tests
 * are not bundled; the root `tsc --build` and `tsc` here still type-check it.
 *
 * The stamp lives in `.next/cache`, which `files` leaves out of the package.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const stamp = join(root, '.next', 'cache', 'build-inputs');
// npm rewrites this lockfile whenever an install changes node_modules.
const installed = resolve(root, '..', '..', 'node_modules', '.package-lock.json');

/** The files under `dir`, sorted, relative to the package. */
function listFiles(dir) {
	return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === 'node_modules' || path === '.next' ? [] : listFiles(path);
		return /\.(md|tsbuildinfo)$/.test(entry.name) || path === 'next-env.d.ts' ? [] : [path];
	});
}

function inputsHash() {
	const hash = createHash('sha256');
	const add = (name, content) => hash.update(`${name}\0${content.length}\0`).update(content);
	add('node', process.version);
	for (const name of Object.keys(process.env).sort()) {
		if (/^(_*NEXT_|TURBOPACK|NODE_ENV$|NODE_OPTIONS$)/.test(name)) add(name, process.env[name]);
	}
	add('node_modules', readFileSync(installed));
	for (const file of listFiles('').sort()) add(file, readFileSync(join(root, file)));
	return hash.digest('hex');
}

const inputs = existsSync(installed) ? inputsHash() : undefined;
if (inputs && existsSync(stamp) && readFileSync(stamp, 'utf8') === inputs) {
	console.log('Dashboard is up to date.');
} else {
	rmSync(stamp, { force: true });
	const next = createRequire(import.meta.url).resolve('next/dist/bin/next');
	const { status } = spawnSync(process.execPath, [next, 'build'], { cwd: root, stdio: 'inherit' });
	if (status !== 0) process.exit(status ?? 1);
	if (inputs) writeFileSync(stamp, inputs);
}

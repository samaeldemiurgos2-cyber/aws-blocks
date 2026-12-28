// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Removes compiled tests whose source file is gone.
 *
 * `tsc` never deletes the output of a removed or renamed source file, and the
 * packages' test scripts run every `dist/**` test, so after a branch switch or
 * a rebase the suite fails on tests that no longer exist. The root `build` and
 * `build:e2e` scripts run this file before they compile.
 *
 * Usage:
 *   node scripts/prune-stale-tests.mjs
 */

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const PACKAGES = resolve(import.meta.dirname, '..', 'packages');

for (const pkg of readdirSync(PACKAGES)) {
	const root = join(PACKAGES, pkg);
	const dist = join(root, 'dist');
	const src = join(root, 'src');
	if (!existsSync(dist) || !existsSync(src)) continue;
	let pruned = false;
	for (const file of readdirSync(dist, { recursive: true })) {
		const [, test] = /^(.*\.test)(?:\.d\.ts|\.js)(?:\.map)?$/.exec(file) ?? [];
		if (!test || file.includes('node_modules')) continue;
		if (existsSync(join(src, `${test}.ts`)) || existsSync(join(src, `${test}.tsx`))) continue;
		rmSync(join(dist, file));
		pruned = true;
		if (file.endsWith('.js')) console.log(`Removed packages/${pkg}/dist/${file}: its source is gone.`);
	}
	if (!pruned) continue;
	// The build info still lists the removed output as emitted, so tsc would not
	// write it again if the source came back.
	for (const dir of [root, dist]) {
		for (const file of readdirSync(dir)) {
			if (file.endsWith('.tsbuildinfo')) rmSync(join(dir, file));
		}
	}
}

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { type SpawnSyncOptions, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIST_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Baseline-writing probes use the file's isolated project, or dist in a standalone/serial run. */
export function baselineProbeCwd(override?: string): string {
	return override ?? process.env.BB_AUTH_UNIT_FILE_DIR ?? DIST_DIR;
}

let counter = 0;
export function nextProbeId(): string {
	return `${process.pid}.${counter++}`;
}

/** Run a generated ES module under the CDK condition; callers interpret its output. */
export function runCdkProbe(path: string, source: string, options: Pick<SpawnSyncOptions, 'cwd' | 'env'>) {
	try {
		writeFileSync(path, source);
		return spawnSync(process.execPath, ['--conditions=cdk', path], {
			cwd: options.cwd,
			env: options.env,
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
		});
	} finally {
		rmSync(path, { force: true });
	}
}

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A rule for the test sources of every package, checked as a text scan. It sits
 * with the CLI tests because they are the ones that start the CLI as a child.
 *
 * Run: node --test dist/cli/child-env.test.js
 */
import assert from 'node:assert';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');
const packageDirs = readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })
	.filter((d) => d.isDirectory())
	.map((d) => d.name)
	.sort();

/** Test sources under `packages/<pkg>/src`, as repo-relative paths. */
function testFiles(pkg: string): string[] {
	const src = join(repoRoot, 'packages', pkg, 'src');
	if (!existsSync(src)) return [];
	return readdirSync(src, { recursive: true, encoding: 'utf-8' })
		.map((file) => file.replaceAll('\\', '/'))
		.filter((file) => /\.test\.tsx?$/.test(file))
		.map((file) => `packages/${pkg}/src/${file}`)
		.sort();
}

// The test scripts load scripts/test-telemetry-off.env, but a child started with a
// hand-built `env` does not inherit it. Such a child sent real usage events from a
// developer's machine, and on a machine that had never run the CLI it printed the
// first-run notice to stderr: the suite failed once and passed ever after.
test('a test that builds a child process environment by hand turns telemetry off in it', () => {
	const offenders: string[] = [];
	for (const file of packageDirs.flatMap(testFiles)) {
		const lines = readFileSync(join(repoRoot, file), 'utf-8').split('\n');
		lines.forEach((line, i) => {
			if (!/\benv:\s*\{\s*PATH:\s*process\.env\.PATH\b/.test(line)) return;
			const literal = lines.slice(i, i + 6).join('\n');
			const end = literal.indexOf('}');
			if (!(end === -1 ? literal : literal.slice(0, end)).includes('CDK_DISABLE_CLI_TELEMETRY')) {
				offenders.push(`${file}:${i + 1}  ${line.trim()}`);
			}
		});
	}
	assert.deepStrictEqual(
		offenders,
		[],
		`These tests start a child process with a hand-built environment that leaves telemetry on:\n  ${offenders.join('\n  ')}\n\n` +
			"Add `CDK_DISABLE_CLI_TELEMETRY: '1'` to the `env` object (before any `...env` spread, so a test that checks " +
			'telemetry can still turn it on). The child does not inherit scripts/test-telemetry-off.env.',
	);
});

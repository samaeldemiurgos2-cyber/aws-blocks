// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { synthGuard } from './synth-guard.js';

// Runs from packages/core/dist/cdk/.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

function synthGuardMessage(className: string, method: string): string {
	try {
		synthGuard(className, method);
	} catch (err) {
		return (err as Error).message;
	}
	throw new Error('synthGuard did not throw');
}

test('synthGuard throws an error mentioning the class and method name', () => {
	assert.throws(
		() => synthGuard('MyBlock', 'doThing'),
		(err: Error) => {
			assert.match(err.message, /MyBlock\.doThing\(\) cannot be called during CDK synth/);
			assert.match(err.message, /--conditions=aws-runtime/);
			return true;
		},
	);
});

test('synthGuard always throws (return type is never)', () => {
	assert.throws(() => synthGuard('X', 'y'));
});

// These docs quote the synth error so a user can recognise it and search for it.
// Compare each quote with what synthGuard actually throws, so rewording the
// message fails here instead of leaving the docs quoting an error that no
// longer exists.
for (const doc of [
	'packages/blocks/README.md',
	'packages/create-blocks-app/resources/AGENTS.md',
	'docs/design/API-DESIGN.md',
]) {
	test(`${doc} quotes the synthGuard error as synthGuard throws it`, () => {
		// Collapse whitespace so a quote wrapped over several lines compares as one.
		const text = readFileSync(join(repoRoot, doc), 'utf-8').replace(/\s+/g, ' ');
		const quotes = [...text.matchAll(/(\w+)\.(\w+)\(\) cannot be called during CDK synth[^"`]*/g)];
		assert.ok(quotes.length > 0, `${doc} quotes the synthGuard error`);
		for (const [quote, className, method] of quotes) {
			const actual = synthGuardMessage(className, method);
			assert.ok(
				actual.startsWith(quote.trim()),
				`${doc} quotes "${quote.trim()}", but synthGuard throws "${actual}"`,
			);
		}
	});
}

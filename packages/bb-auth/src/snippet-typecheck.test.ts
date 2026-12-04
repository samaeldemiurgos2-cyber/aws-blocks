// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSnippetChecker, removeScratch, scratchDir, typecheck, writeFiles } from './test-support/typecheck.js';

test('snippet checks re-read inputs and resolve aliases independently on every compile', () => {
	const dir = scratchDir('snippet-checker');
	const checker = createSnippetChecker();
	const root = join(dir, 'app.ts');
	const check = (alias: string, expectedError?: RegExp) => {
		const paths = { backend: [join(dir, alias)] };
		const diagnostics = checker.check([root], paths);
		assert.deepEqual(diagnostics, typecheck([root], paths), 'warm and cold diagnostics must agree');
		if (expectedError) assert.match(diagnostics.join('\n'), expectedError);
		else assert.deepEqual(diagnostics, []);
	};
	try {
		writeFiles(dir, {
			'app.ts': "import { value } from './api.js'; export const result: string = value;",
			'api.d.ts': "export { value } from 'backend';",
			'first.d.ts': 'export declare const value: string;',
			'second.d.ts': 'export declare const value: number;',
		});
		check('first.d.ts');
		// Same root and re-export, different target. Old resolutions must not follow the declarations.
		check('second.d.ts', /number.*not assignable.*string/);
		writeFiles(dir, { 'second.d.ts': 'export declare const value: string;' });
		check('second.d.ts');
		writeFiles(dir, { 'app.ts': "import { value } from './api.js'; export const result: number = value;" });
		check('second.d.ts', /string.*not assignable.*number/);
		rmSync(join(dir, 'api.d.ts'));
		check('second.d.ts', /Cannot find module/);

		// A package.json format change must reach the resolver even when the re-export's text is unchanged.
		writeFiles(dir, {
			'app.ts': "import { value } from 'fixture'; export const result: string = value;",
			'node_modules/fixture/package.json': JSON.stringify({ type: 'module', types: './index.d.ts' }),
			'node_modules/fixture/index.d.ts': "export { value } from 'conditional';",
			'node_modules/conditional/package.json': JSON.stringify({
				exports: { import: './esm.d.mts', require: './cjs.d.cts' },
			}),
			'node_modules/conditional/esm.d.mts': 'export declare const value: string;',
			'node_modules/conditional/cjs.d.cts': 'export declare const value: number;',
		});
		check('first.d.ts');
		writeFiles(dir, { 'node_modules/fixture/package.json': JSON.stringify({ type: 'commonjs', types: './index.d.ts' }) });
		check('first.d.ts', /number.*not assignable.*string/);
	} finally {
		checker.dispose();
		removeScratch(dir);
	}
});

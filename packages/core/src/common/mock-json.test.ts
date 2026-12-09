// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Covers the shared read/write of a mock's single-object JSON data file.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MockDataFileError, readMockJsonObject, writeMockFileAtomic } from './mock-json.js';

describe('readMockJsonObject', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'mock-json-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('returns undefined for an absent file', () => {
		assert.equal(readMockJsonObject(join(dir, 'settings.json')), undefined);
	});

	it('returns the text and the parsed object', () => {
		const path = join(dir, 'settings.json');
		writeFileSync(path, '{"a": -0}');
		const file = readMockJsonObject(path);
		assert.equal(file?.text, '{"a": -0}');
		assert.deepEqual(file?.value, { a: -0 });
	});

	it('throws MockDataFileError naming the file for invalid JSON', () => {
		const path = join(dir, 'settings.json');
		writeFileSync(path, '{"a": 1');
		assert.throws(
			() => readMockJsonObject(path),
			(error: unknown) =>
				error instanceof MockDataFileError &&
				error.name === 'MockDataFileError' &&
				error.message.includes(path) &&
				/is not valid JSON/.test(error.message),
		);
		assert.equal(readFileSync(path, 'utf8'), '{"a": 1');
	});

	it('throws for JSON that is not an object', () => {
		for (const text of ['[]', 'null', '"x"', '3']) {
			const path = join(dir, 'settings.json');
			writeFileSync(path, text);
			assert.throws(() => readMockJsonObject(path), /must contain a JSON object/, text);
		}
	});
});

describe('writeMockFileAtomic', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'mock-json-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('replaces the file and leaves no temp file behind', () => {
		const path = join(dir, 'settings.json');
		writeFileSync(path, '{"old": true}');
		writeMockFileAtomic(path, '{"new": true}');
		assert.equal(readFileSync(path, 'utf8'), '{"new": true}');
		assert.deepEqual(readdirSync(dir), ['settings.json']);
	});

	it('removes the temp file when the rename fails', () => {
		// Renaming a file over a directory fails, after the temp file is written.
		mkdirSync(join(dir, 'settings.json'));
		assert.throws(() => writeMockFileAtomic(join(dir, 'settings.json'), '{}'));
		assert.deepEqual(readdirSync(dir), ['settings.json']);
	});
});

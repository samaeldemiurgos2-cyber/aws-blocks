// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

/**
 * A mock's JSON data file exists but is not a JSON object.
 *
 * Thrown instead of reading the file as empty: a block that read it as `{}`
 * and wrote one key back would drop every other key in the file. The file is
 * left unchanged so the user can fix or delete it.
 */
export class MockDataFileError extends Error {
	// Not branded via `brandBlocksError`: the message carries an absolute local
	// path that must not reach a client.
	override name = 'MockDataFileError';
}

/**
 * Read a mock data file that holds one JSON object.
 *
 * Returns `undefined` when the file does not exist, and the file's text with
 * its parsed object otherwise. The text is returned so a caller can rewrite
 * the file without re-encoding values it did not change.
 *
 * @throws {MockDataFileError} If the file exists but is not valid JSON or does
 *   not hold a JSON object. The file is left unchanged.
 */
export function readMockJsonObject(path: string): { text: string; value: Record<string, unknown> } | undefined {
	let text: string;
	try {
		text = readFileSync(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new MockDataFileError(
			`Local data file ${path} is not valid JSON (${(error as Error).message}). ` +
				'Fix or delete it; it was left unchanged so no data is lost.',
		);
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new MockDataFileError(
			`Local data file ${path} must contain a JSON object. ` +
				'Fix or delete it; it was left unchanged so no data is lost.',
		);
	}
	return { text, value: parsed as Record<string, unknown> };
}

/**
 * Replace a mock data file's contents atomically.
 *
 * Writes a temp file next to `path` and renames it over the target, so another
 * process reading at the same time (dev server, test runner, dashboard) sees
 * the old file or the new one, never a truncated one that
 * {@link readMockJsonObject} would reject.
 */
export function writeMockFileAtomic(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
	try {
		writeFileSync(tmp, text);
		renameSync(tmp, path);
	} catch (error) {
		// Do not leave a stray temp file next to the user's data.
		try {
			unlinkSync(tmp);
		} catch {}
		throw error;
	}
}

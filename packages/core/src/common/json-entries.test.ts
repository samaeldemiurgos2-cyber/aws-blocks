// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setJsonObjectEntry } from './json-entries.js';

describe('setJsonObjectEntry', () => {
	test('leaves other entries byte for byte, including values a parse would change', () => {
		const text = '{\n  "a": -0,\n  "b": 1e400,\n  "c": 9007199254740993,\n  "d": "x"\n}';
		const out = setJsonObjectEntry(text, 'd', 'y');
		assert.equal(out, '{\n  "a": -0,\n  "b": 1e400,\n  "c": 9007199254740993,\n  "d": "y"\n}');
	});

	test('output matches JSON.stringify layout for ordinary values', () => {
		const obj = { a: 1, nested: { list: [1, 2, { z: 'q' }] }, s: 'with "quotes", commas } and ]' };
		const text = JSON.stringify(obj, null, 2);
		assert.equal(setJsonObjectEntry(text, 'a', 2), JSON.stringify({ ...obj, a: 2 }, null, 2));
		assert.equal(setJsonObjectEntry(text, 's', 'new'), JSON.stringify({ ...obj, s: 'new' }, null, 2));
	});

	test('adds a new entry at the end and writes a nested value with the same layout', () => {
		const out = setJsonObjectEntry('{\n  "a": 1\n}', 'b', { k: [1, 2] });
		assert.equal(out, JSON.stringify({ a: 1, b: { k: [1, 2] } }, null, 2));
	});

	test('removes an entry when the value is undefined', () => {
		assert.equal(setJsonObjectEntry('{"a":1,"b":2}', 'a', undefined), '{\n  "b": 2\n}');
		assert.equal(setJsonObjectEntry('{"a":1}', 'a', undefined), '{}');
	});

	test('passes the entry key to toJSON, as JSON.stringify of the whole object does', () => {
		const value = { toJSON: (key: string) => ({ key }) };
		const out = setJsonObjectEntry('{"a": 1}', 'b', value);
		assert.equal(out, JSON.stringify({ a: 1, b: value }, null, 2));
		assert.deepEqual(JSON.parse(out as string), { a: 1, b: { key: 'b' } });
		// A toJSON that returns undefined leaves the entry out, as JSON.stringify does.
		assert.equal(setJsonObjectEntry('{"a": 1}', 'a', { toJSON: () => undefined }), '{}');
	});

	test('handles an empty object and keys with escapes', () => {
		assert.equal(setJsonObjectEntry('{}', 'a', 1), '{\n  "a": 1\n}');
		const out = setJsonObjectEntry('{"a\\"b": 1}', 'c', 2);
		assert.deepEqual(JSON.parse(out as string), { 'a"b': 1, c: 2 });
	});

	test('returns null for text that is not a JSON object', () => {
		assert.equal(setJsonObjectEntry('not json', 'a', 1), null);
		assert.equal(setJsonObjectEntry('[1,2]', 'a', 1), null);
		assert.equal(setJsonObjectEntry('null', 'a', 1), null);
		assert.equal(setJsonObjectEntry('', 'a', 1), null);
	});

	test('the result always parses', () => {
		const out = setJsonObjectEntry('{"a": 1e400, "b": [ ], "c": { }}', 'd', true);
		assert.deepEqual(JSON.parse(out as string), { a: Number.POSITIVE_INFINITY, b: [], c: {}, d: true });
	});
});

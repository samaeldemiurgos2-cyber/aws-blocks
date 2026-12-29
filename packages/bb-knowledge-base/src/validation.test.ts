// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { describe, test } from 'node:test';
import { isBlocksError } from '@aws-cdk-blocks/core';
import { KnowledgeBaseErrors } from './errors.js';
import {
	MAX_FILTER_KEY_LENGTH,
	MAX_QUERY_LENGTH,
	metadataFilterProblem,
	validateRetrieveFilter,
	validateRetrieveQuery,
} from './validation.js';

describe('metadataFilterProblem', () => {
	test('accepts filters whose every condition has a non-empty string equals', () => {
		assert.strictEqual(metadataFilterProblem({ folder: { equals: 'faq' } }), undefined);
		assert.strictEqual(metadataFilterProblem({ folder: { equals: 'faq' }, tenant: { equals: 'acme' } }), undefined);
	});

	test('reports every shape that would not narrow the search', () => {
		const bad: unknown[] = [
			null,
			undefined,
			'faq',
			0,
			false,
			[],
			{},
			{ '': { equals: 'faq' } },
			{ folder: {} },
			{ folder: null },
			{ folder: 'faq' },
			{ folder: [] },
			{ folder: { equals: undefined } },
			{ folder: { equals: null } },
			{ folder: { equals: 1 } },
			{ folder: { equals: '' } },
			{ folder: { contains: 'faq' } },
			{ folder: { equals: 'faq', notEquals: 'guides' } },
			{ folder: { equals: 'faq' }, tenant: {} },
		];
		for (const value of bad) {
			assert.strictEqual(
				typeof metadataFilterProblem(value),
				'string',
				`expected a problem for ${JSON.stringify(value)}`,
			);
		}
	});
});

describe('validateRetrieveFilter', () => {
	test('an omitted filter means an unfiltered search', () => {
		assert.strictEqual(validateRetrieveFilter(undefined), undefined);
	});

	test('returns a valid filter unchanged', () => {
		const filter = { folder: { equals: 'faq' } };
		assert.strictEqual(validateRetrieveFilter(filter), filter);
	});

	test('throws KnowledgeBaseValidationError for an explicit null or an empty filter', () => {
		for (const value of [null, {}, { folder: {} }]) {
			assert.throws(
				() => validateRetrieveFilter(value),
				(e: unknown) => isBlocksError(e, KnowledgeBaseErrors.ValidationError),
				`expected a ValidationError for ${JSON.stringify(value)}`,
			);
		}
	});
});

describe('Bedrock request limits', () => {
	test('a filter key may have 1 to 100 characters', () => {
		assert.strictEqual(metadataFilterProblem({ ['k'.repeat(100)]: { equals: 'x' } }), undefined);
		assert.strictEqual(
			metadataFilterProblem({ ['k'.repeat(101)]: { equals: 'x' } }),
			'has a key longer than 100 characters',
		);
		// Counted by code point: 100 emoji are 200 UTF-16 code units but 100 characters.
		assert.strictEqual(metadataFilterProblem({ ['\u{1F600}'.repeat(100)]: { equals: 'x' } }), undefined);
	});

	test('validateRetrieveQuery accepts up to 20,000 characters and rejects longer queries', () => {
		const atLimit = 'q'.repeat(MAX_QUERY_LENGTH);
		assert.strictEqual(validateRetrieveQuery(atLimit), atLimit);
		assert.strictEqual(validateRetrieveQuery('\u{1F600}'.repeat(MAX_QUERY_LENGTH)).length, 2 * MAX_QUERY_LENGTH);
		for (const bad of [`${atLimit}q`, 'word '.repeat(4001), '', '   ', undefined, 42]) {
			assert.throws(
				() => validateRetrieveQuery(bad),
				(e: unknown) => isBlocksError(e, KnowledgeBaseErrors.ValidationError),
			);
		}
	});

	test('the limits are the documented Bedrock values', () => {
		assert.strictEqual(MAX_QUERY_LENGTH, 20_000);
		assert.strictEqual(MAX_FILTER_KEY_LENGTH, 100);
	});
});

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Caller-input checks shared by the mock (`index.mock.ts`), the AWS runtime
 * (`index.aws.ts`) and `asAgentTool()` (`agent-tool.ts`), so a query or filter is
 * accepted or rejected the same way on every path. See "Mock and AWS validation parity"
 * in `docs/reference/building-block-structure.md`.
 */
import { blocksError, KnowledgeBaseErrors } from './errors.js';
import type { MetadataFilter } from './types.js';

/**
 * Longest query text Bedrock's `Retrieve` accepts (`KnowledgeBaseQuery.text`: maximum length 20,000).
 * Checked on both runtimes so a too-long query fails the same way locally as on AWS.
 */
export const MAX_QUERY_LENGTH = 20_000;

/** Longest metadata filter key Bedrock accepts (`FilterAttribute.key`: length 1 to 100). */
export const MAX_FILTER_KEY_LENGTH = 100;

/**
 * Count a string's characters by Unicode code point, the unit of a Smithy `length` constraint, so a
 * character outside the Basic Multilingual Plane (an emoji) counts once, not as the two UTF-16 code
 * units of `String.length`. Code points never outnumber UTF-16 code units, so this never rejects a
 * string Bedrock accepts, whichever of the two units Bedrock counts; the cost is that a string of
 * many such characters may pass here and still be rejected by Bedrock.
 *
 * Stops counting once the count passes `limit`, so the result is exact up to `limit + 1`.
 */
function characterCount(value: string, limit: number): number {
	// A string within the limit by `length` is within it by code point too.
	if (value.length <= limit) return value.length;
	// Each code point is at most two code units, so this many units is over the limit either way.
	if (value.length > 2 * limit) return limit + 1;
	let count = 0;
	for (const _ of value) if (++count > limit) break;
	return count;
}

/** The condition operators a {@link MetadataFilter} supports. v1 ships `equals` only. */
const SUPPORTED_OPERATORS: ReadonlySet<string> = new Set(['equals']);

/**
 * Describe what is wrong with a metadata filter, or return `undefined` when it is valid.
 *
 * A valid filter is a non-empty plain object whose every key is a string of 1 to 100 characters
 * (Bedrock's limit for a filter key) mapped to a
 * condition object with exactly one supported operator (`equals`) holding a non-empty string.
 * A key over 100 characters is reported because Bedrock rejects it. Every other shape is
 * reported because it would otherwise widen the search instead of narrowing it: `null` and `{}` ran an unfiltered search on both runtimes, and a condition
 * without a string `equals` matched every document lacking the key in the mock and reached
 * Bedrock as `{ equals: { key } }` with no value.
 *
 * The returned text completes a sentence about the filter ("... is null") and quotes key
 * names but never condition values, so it is safe to put in a branded error message.
 */
export function metadataFilterProblem(filter: unknown): string | undefined {
	if (filter === null) return 'is null';
	if (typeof filter !== 'object') return `is of type ${typeof filter}, not an object`;
	if (Array.isArray(filter)) return 'is an array, not an object';
	const entries = Object.entries(filter);
	if (entries.length === 0) return 'is empty';
	for (const [key, condition] of entries) {
		if (key.length === 0) return 'has an empty key';
		// Bedrock rejects a key over 100 characters. The key is not quoted: it is too long to read.
		if (characterCount(key, MAX_FILTER_KEY_LENGTH) > MAX_FILTER_KEY_LENGTH) {
			return `has a key longer than ${MAX_FILTER_KEY_LENGTH} characters`;
		}
		if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) {
			return `has no condition object for "${key}"`;
		}
		const operators = Object.keys(condition);
		// Reject unknown operators rather than ignore them: a caller who writes
		// `{ contains: 'x' }` expects narrowing that v1 can't provide.
		const unsupported = operators.find((op) => !SUPPORTED_OPERATORS.has(op));
		if (unsupported !== undefined) {
			return `uses unsupported operator "${unsupported}" for "${key}" (only \`equals\` is supported)`;
		}
		const equals: unknown = (condition as { equals?: unknown }).equals;
		// An empty string is rejected too: it is what a missing id (`user.tenantId ?? ''`)
		// usually turns into, and it never names a real scope.
		if (typeof equals !== 'string' || equals.length === 0) return `has no non-empty string \`equals\` for "${key}"`;
	}
	return undefined;
}

/**
 * Check the `filter` passed to `retrieve()`. Call it before any search or SDK call.
 *
 * Only an omitted (`undefined`) filter means "search everything". Any other value must be a
 * valid {@link MetadataFilter} (see {@link metadataFilterProblem}); an explicit `null`, `{}` or a
 * malformed condition throws `KnowledgeBaseErrors.ValidationError`.
 *
 * @returns The filter, typed, or `undefined` when none was given.
 * @throws {KnowledgeBaseValidationError} If the filter is present but not a valid `MetadataFilter`.
 */
export function validateRetrieveFilter(filter: unknown): MetadataFilter | undefined {
	if (filter === undefined) return undefined;
	const problem = metadataFilterProblem(filter);
	if (problem !== undefined) {
		throw blocksError(
			KnowledgeBaseErrors.ValidationError,
			`retrieve() filter ${problem}. Pass a filter such as { folder: { equals: 'faq' } }, ` +
				'or omit `filter` to search the whole knowledge base.',
		);
	}
	return filter as MetadataFilter;
}

/**
 * Check the `query` passed to `retrieve()`. Call it first, before the options are checked.
 *
 * A query must be a string with at least one non-whitespace character and at most
 * {@link MAX_QUERY_LENGTH} (20,000) characters, Bedrock's limit for the query text. The check
 * counts by Unicode code point, so it never rejects a query Bedrock accepts.
 *
 * @returns The query, unchanged.
 * @throws {KnowledgeBaseValidationError} If the query is not a string, is empty or whitespace-only,
 *   or is longer than 20,000 characters.
 */
export function validateRetrieveQuery(query: unknown): string {
	if (typeof query !== 'string') {
		throw blocksError(KnowledgeBaseErrors.ValidationError, 'Query must be a non-empty string.');
	}
	// Length first, so an oversized query is rejected before `trim()` copies it.
	if (characterCount(query, MAX_QUERY_LENGTH) > MAX_QUERY_LENGTH) {
		throw blocksError(
			KnowledgeBaseErrors.ValidationError,
			`Query must be at most ${MAX_QUERY_LENGTH} characters. Shorten the query, for example by ` +
				'searching for a summary or the first part of a long text.',
		);
	}
	if (!query.trim()) {
		throw blocksError(KnowledgeBaseErrors.ValidationError, 'Query must be a non-empty string.');
	}
	return query;
}

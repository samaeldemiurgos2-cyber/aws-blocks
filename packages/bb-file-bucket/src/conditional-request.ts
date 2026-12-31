// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `ETag`, conditional request and `Range` rules for the dev file-server, so a
 * presigned URL answers them locally the way S3 does.
 */

import { createHash } from 'node:crypto';

/** The quoted MD5 of the body: what S3 returns for a single PutObject with SSE-S3. */
export function etagOf(body: Buffer): string {
	return `"${createHash('md5').update(body).digest('hex')}"`;
}

/** Whether an `If-Match` / `If-None-Match` value (`*` or a list of ETags) names `etag`. */
export function matchesEtag(header: string, etag: string): boolean {
	const bare = (tag: string) =>
		tag
			.trim()
			.replace(/^W\//, '')
			.replace(/^"(.*)"$/, '$1');
	return header.trim() === '*' || header.split(',').some((tag) => bare(tag) === bare(etag));
}

/**
 * Resolve a `Range` header against a body of `size` bytes.
 *
 * @returns The first and last byte to send, `'unsatisfiable'` for a range with
 *   no byte in the body (HTTP 416), or `undefined` when the whole body is sent:
 *   no header, one that isn't a valid byte range, or several ranges, which S3
 *   doesn't support.
 */
export function resolveRange(
	header: string | undefined,
	size: number,
): { start: number; end: number } | 'unsatisfiable' | undefined {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
	if (!match) return undefined;
	const [, first, last] = match;
	if (first === '') {
		if (last === '') return undefined;
		const length = Math.min(Number(last), size);
		return length === 0 ? 'unsatisfiable' : { start: size - length, end: size - 1 };
	}
	const start = Number(first);
	if (last !== '' && Number(last) < start) return undefined;
	if (start >= size) return 'unsatisfiable';
	return { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}

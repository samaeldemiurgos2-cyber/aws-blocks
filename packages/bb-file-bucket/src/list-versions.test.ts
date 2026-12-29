// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Paging of `listVersions()` on the AWS runtime.
 *
 * S3 has no "versions of this exact key" request: the runtime lists by prefix,
 * so the listing also holds every longer key that starts with the requested
 * one. These tests answer the SDK at the HTTP layer from an in-memory listing,
 * so keys and markers go through the SDK's own serialization, and count the
 * requests.
 */

import assert from 'node:assert';
import { describe, test } from 'node:test';
import { Scope } from '@aws-cdk-blocks/core';
import { S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { FileBucket } from './index.aws.js';

const PAGE_SIZE = 5;

interface Entry {
	key: string;
	versionId: string;
	deleteMarker?: boolean;
}

/**
 * Which entry a truncated page's `NextKeyMarker` / `NextVersionIdMarker` name.
 * The S3 API reference describes these as the first entry not returned, and
 * `KeyMarker` as the last entry returned. Paging must be right under both.
 */
type MarkerStyle = 'first-not-returned' | 'last-returned';
const MARKER_STYLES: readonly MarkerStyle[] = ['first-not-returned', 'last-returned'];

interface FakeS3Options {
	markers?: MarkerStyle;
	/** Answer the nth request (1-based) with a 403. */
	failOnCall?: number;
	/** Report truncated pages without `NextKeyMarker` / `NextVersionIdMarker`. */
	omitMarkers?: boolean;
}

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** `count` entries of `key`, newest first. */
function entries(key: string, count: number, deleteMarker = false): Entry[] {
	return Array.from({ length: count }, (_, i) => ({
		key,
		versionId: `${deleteMarker ? 'd' : 'v'}${i}`,
		deleteMarker,
	}));
}

/** One version of each of `count` keys that start with `key`. */
function siblings(key: string, count: number): Entry[] {
	return Array.from({ length: count }, (_, i) => ({ key: `${key}${i}`, versionId: 'other' }));
}

let n = 0;

/** An AWS-runtime bucket whose S3 client is answered from `stored`. */
function bucketHolding(stored: Entry[], options: FakeS3Options = {}): { bucket: FileBucket; calls: () => number } {
	const { markers = 'last-returned', failOnCall, omitMarkers } = options;
	// Keys in UTF-8 binary order, as S3 lists them; the sort is stable, so each key's entries stay newest first.
	const listing = [...stored].sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
	let calls = 0;
	const requestHandler = {
		async handle(request: { query: Record<string, string | undefined> }) {
			calls++;
			if (calls === failOnCall) {
				return {
					response: {
						statusCode: 403,
						headers: {},
						body: Buffer.from('<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>'),
					},
				};
			}
			const { prefix = '', 'key-marker': keyMarker, 'version-id-marker': versionIdMarker } = request.query;
			const matching = listing.filter((e) => e.key.startsWith(prefix));
			let start = 0;
			if (keyMarker !== undefined) {
				const at = matching.findIndex((e) => e.key === keyMarker && e.versionId === versionIdMarker);
				assert.notStrictEqual(at, -1, `unknown marker ${keyMarker} ${versionIdMarker}`);
				start = markers === 'last-returned' ? at + 1 : at;
			}
			const end = Math.min(start + PAGE_SIZE, matching.length);
			const truncated = end < matching.length;
			const next = matching[markers === 'last-returned' ? end - 1 : end];
			const body = [
				`<ListVersionsResult><IsTruncated>${truncated}</IsTruncated>`,
				truncated && !omitMarkers
					? `<NextKeyMarker>${escapeXml(next.key)}</NextKeyMarker><NextVersionIdMarker>${next.versionId}</NextVersionIdMarker>`
					: '',
				...matching.slice(start, end).map((e) => {
					const tag = e.deleteMarker ? 'DeleteMarker' : 'Version';
					return `<${tag}><Key>${escapeXml(e.key)}</Key><VersionId>${e.versionId}</VersionId></${tag}>`;
				}),
				'</ListVersionsResult>',
			].join('');
			return { response: { statusCode: 200, headers: {}, body: Buffer.from(body) } };
		},
	};
	const bucket = new FileBucket(new Scope('root'), `fb-list-versions-${n++}`);
	// `s3` is private, and the SDK's handler type covers far more than this fake answers.
	(bucket as unknown as { s3: S3Client }).s3 = new S3Client({
		region: 'us-east-1',
		credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
		requestHandler: requestHandler as unknown as S3ClientConfig['requestHandler'],
	});
	return { bucket, calls: () => calls };
}

const ids = (versions: { versionId: string }[]) => versions.map((v) => v.versionId).sort();

for (const markers of MARKER_STYLES) {
	describe(`listVersions() paging on AWS, markers name the ${markers} entry`, () => {
		for (const count of [0, 10, 1000]) {
			test(`takes one request with ${count} other keys sharing the prefix`, async () => {
				const { bucket, calls } = bucketHolding([...entries('img1', 3), ...siblings('img1', count)], {
					markers,
				});
				assert.deepStrictEqual(ids(await bucket.listVersions('img1')), ['v0', 'v1', 'v2']);
				assert.strictEqual(calls(), 1);
			});
		}

		test('a key that only prefixes other keys has no versions, after one request', async () => {
			const { bucket, calls } = bucketHolding(siblings('img1', 1000), { markers });
			assert.deepStrictEqual(await bucket.listVersions('img1'), []);
			assert.strictEqual(calls(), 1);
		});

		// One below, at and above a page boundary, and several pages.
		for (const count of [PAGE_SIZE - 1, PAGE_SIZE, PAGE_SIZE + 1, 4 * PAGE_SIZE + 2]) {
			test(`returns each of ${count} versions once, then stops`, async () => {
				const own = entries('img1', count);
				const { bucket, calls } = bucketHolding([...own, ...siblings('img1', 1000)], { markers });
				assert.deepStrictEqual(ids(await bucket.listVersions('img1')), ids(own));
				assert.ok(calls() <= Math.floor(count / PAGE_SIZE) + 1, `${calls()} requests`);
			});
		}

		test('reads past pages that hold only delete markers of the key', async () => {
			const { bucket } = bucketHolding(
				[...entries('img1', 2 * PAGE_SIZE + 1, true), ...entries('img1', 2), ...siblings('img1', 20)],
				{ markers },
			);
			assert.deepStrictEqual(ids(await bucket.listVersions('img1')), ['v0', 'v1']);
		});

		for (const key of ['été/日本語.txt', '😀', 'a b+c%20d&e=f<g>.txt', '100%', '&amp;']) {
			test(`pages through ${JSON.stringify(key)} and stops at longer keys`, async () => {
				const own = entries(key, PAGE_SIZE + 2);
				// U+FFFD sorts before U+1F600 in UTF-8 and after it in UTF-16.
				const longer = ['!', '\uFFFD', '😀', '%20', 'é'].flatMap((suffix) => siblings(key + suffix, 20));
				const { bucket, calls } = bucketHolding([...longer, ...own], { markers });
				assert.deepStrictEqual(ids(await bucket.listVersions(key)), ids(own));
				assert.strictEqual(calls(), 2);
			});
		}
	});
}

test('listVersions() ends when a truncated page carries no marker', async () => {
	const { bucket, calls } = bucketHolding(entries('img1', PAGE_SIZE + 1), { omitMarkers: true });
	assert.strictEqual((await bucket.listVersions('img1')).length, PAGE_SIZE);
	assert.strictEqual(calls(), 1);
});

test('listVersions() rejects when a later page of the key fails, instead of returning part of the history', async () => {
	const own = entries('img1', 2 * PAGE_SIZE + 1);
	const { bucket } = bucketHolding(own, { failOnCall: 2 });
	await assert.rejects(bucket.listVersions('img1'), { name: 'AccessDenied' });
	assert.deepStrictEqual(ids(await bucket.listVersions('img1')), ids(own));
});

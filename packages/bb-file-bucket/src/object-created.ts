// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared plumbing for `onObjectCreated`, used by the mock, AWS-runtime and CDK
 * layers. Delivery is an internal `AsyncJob` child whose queue receives S3
 * event notification messages. On AWS, S3 writes them to the queue; the mock
 * submits the same message shape after each matching write, so both layers
 * run the identical parse-and-dispatch path below. No runtime imports.
 */
import type { ChildLogger } from '@aws-cdk-blocks/bb-logger';
import type { FileBucketOptions, ObjectCreatedEvent, ObjectCreatedOptions } from './types.js';
import { assertValidKey, assertValidPrefix } from './validation.js';

/**
 * Child id of the internal AsyncJob that delivers object-created events. Every
 * layer builds the child under this id, so the runtime job derives the same
 * `fullId` (and queue name) the CDK layer provisioned.
 */
export const OBJECT_CREATED_JOB_ID = 'on-object-created';

/**
 * The part of an S3 event notification message this block reads. S3 also sends
 * an `s3:TestEvent` message (no `Records`) when the notification is first
 * configured; it yields no events. For an unversioned bucket, S3 documents
 * `versionId` as null or not present.
 */
export interface S3NotificationMessage {
	Records?: Array<{
		eventName: string;
		s3: { object: { key: string; size: number; versionId?: string | null } };
	}>;
}

/** S3 URL-encodes notification keys, with `+` for a space. Decode back to the key `get()` takes. */
function decodeS3EventKey(key: string): string {
	return decodeURIComponent(key.replace(/\+/g, ' '));
}

/**
 * Encode a key the way S3 writes it in event notifications, which is also the
 * form S3 matches notification `prefix`/`suffix` filter values against (a raw
 * `=` or space in a filter silently matches nothing). Verified against S3:
 * a space is `+`; letters, digits, `-`, `_`, `.`, `*` and `/` are kept; every
 * other character is percent-encoded as UTF-8 with uppercase hex — including
 * `! ' ( ) ~`, which `encodeURIComponent` leaves alone.
 */
export function encodeS3NotificationKey(path: string): string {
	return encodeURIComponent(path)
		.replace(/%20/g, '+')
		.replace(/%2F/g, '/')
		.replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Extract the object-created events from one S3 notification message.
 *
 * Every `path` is a key the FileBucket API accepts. S3 stores keys this block
 * rejects (another client can write one with a newline, say), and its event
 * fails here with `ValidationFailed` before the handler runs, so it retries and
 * then lands in the dead-letter queue instead of failing inside the handler's
 * `get()`.
 *
 * The exception is a folder marker: a key ending in `/` that is otherwise
 * valid, such as the zero-byte `photos/` object the S3 console writes for
 * "Create folder". No FileBucket method can address it and retrying can't
 * change that, so it yields no event and is reported through `onFolderMarker`.
 */
export function toObjectCreatedEvents(
	message: S3NotificationMessage,
	onFolderMarker?: (path: string) => void,
): ObjectCreatedEvent[] {
	const events: ObjectCreatedEvent[] = [];
	for (const record of message.Records ?? []) {
		if (!record.eventName.startsWith('ObjectCreated:')) continue;
		const { key, size, versionId } = record.s3.object;
		const path = decodeS3EventKey(key);
		if (path.endsWith('/')) {
			// Still rejects a marker with control characters, `..` segments and so on.
			assertValidPrefix(path);
			onFolderMarker?.(path);
			continue;
		}
		assertValidKey(path);
		// Normalize S3's null to an absent property, as `ObjectCreatedEvent` promises.
		events.push({ path, size, ...(typeof versionId === 'string' ? { versionId } : {}) });
	}
	return events;
}

/** Build the S3 notification message the mock submits for one created object. */
export function toS3NotificationMessage(event: ObjectCreatedEvent): S3NotificationMessage {
	const object = {
		key: encodeS3NotificationKey(event.path),
		size: event.size,
		...(event.versionId !== undefined ? { versionId: event.versionId } : {}),
	};
	return { Records: [{ eventName: 'ObjectCreated:Put', s3: { object } }] };
}

/**
 * The `prefix`/`suffix` filter on the decoded key: both must match when set.
 * The mock uses it to decide whether a write notifies. On AWS, S3 has already
 * filtered on the URL-encoded key, which matches every key this does and a
 * few more: a suffix can match the tail of a percent-escape (suffix `1`
 * matches `report!`, encoded `report%21`). The job handler applies this check
 * again to drop those.
 */
export function matchesObjectCreatedFilter(path: string, options: ObjectCreatedOptions): boolean {
	return (!options.prefix || path.startsWith(options.prefix)) && (!options.suffix || path.endsWith(options.suffix));
}

/**
 * The internal AsyncJob's handler: dispatch each object-created record in a
 * message to the user's handler. Folder markers and keys that matched S3's
 * filter only in their encoded form are skipped and logged, not failed.
 */
export function objectCreatedJobHandler(
	options: ObjectCreatedOptions,
	log?: ChildLogger,
): (message: S3NotificationMessage, context: { receiveCount: number }) => Promise<void> {
	return async (message, context) => {
		const events = toObjectCreatedEvents(message, (path) =>
			log?.warn('onObjectCreated skipped a folder marker (a key ending in "/")', { path }),
		);
		for (const event of events) {
			if (!matchesObjectCreatedFilter(event.path, options)) {
				log?.debug('onObjectCreated skipped a key that matches the filter only in its URL-encoded form', {
					path: event.path,
				});
				continue;
			}
			await options.handler(event, { receiveCount: context.receiveCount });
		}
	};
}

/**
 * Reject `onObjectCreated` on a bucket wrapped with `fromExisting`. Runs
 * before the CDK layer's early return for wrapped buckets, and in the mock, so
 * both reject it the same way. Throws a bare `Error`, like the other synth
 * guards in `validation.ts`.
 */
export function validateObjectCreatedOptions(fullId: string, options?: FileBucketOptions): void {
	if (options?.onObjectCreated && options.bucket) {
		throw new Error(
			`FileBucket "${fullId}": onObjectCreated is not supported on a bucket wrapped with FileBucket.fromExisting. ` +
				`S3 keeps one notification configuration per bucket, which the existing bucket's owner may already manage. ` +
				`Configure an event notification on that bucket directly, or use a FileBucket that this app provisions.`,
		);
	}
}

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * AWS-runtime coverage for `onObjectCreated`. Run under
 * `--conditions=aws-runtime` so the composed AsyncJob is its runtime entry.
 *
 * On AWS, S3 writes its notification message to the internal job's queue and
 * the backend's compute hands each SQS record to that job. These tests feed
 * such a record to the job the FileBucket registered and check what reaches
 * the user's handler. Nothing here calls S3 or SQS.
 */

import assert from 'node:assert';
import { describe, test } from 'node:test';
import { getAsyncJob } from '@aws-cdk-blocks/bb-async-job/job-registry';
import { Scope } from '@aws-cdk-blocks/core';
import { sanitizeConfigKey } from '@aws-cdk-blocks/core/bb-utils';
import type { FileBucketOptions, ObjectCreatedContext, ObjectCreatedEvent } from './index.aws.js';
import { FileBucket } from './index.aws.js';

type Call = { event: ObjectCreatedEvent; context: ObjectCreatedContext };

/**
 * Build a FileBucket with `onObjectCreated` and return a function that delivers
 * one S3 notification message the way the compute does: as an SQS record to the
 * internal job. Synth passes the job's queue URL to the runtime as config; the
 * job registers as a consumer only when it is set.
 */
function deliverTo(
	filter: { prefix?: string; suffix?: string },
	extra?: Pick<FileBucketOptions, 'bucket' | 'logger'>,
): { calls: Call[]; registered: boolean; deliver: (records: unknown[], receiveCount?: number) => Promise<void> } {
	const scope = new Scope(`fb-${Math.random().toString(36).slice(2)}`);
	const jobFullId = `${scope.fullId}-inbox-on-object-created`;
	const envKey = `BLOCKS_QUEUE_URL_${sanitizeConfigKey(jobFullId)}`;
	process.env[envKey] = `https://sqs.us-east-1.amazonaws.com/000000000000/${jobFullId}`;
	const calls: Call[] = [];
	try {
		new FileBucket(scope, 'inbox', {
			...extra,
			onObjectCreated: {
				...filter,
				handler: async (event, context) => {
					calls.push({ event, context });
				},
			},
		});
	} finally {
		delete process.env[envKey];
	}
	const job = getAsyncJob(jobFullId);
	return {
		calls,
		registered: job !== undefined,
		deliver: async (records, receiveCount = 1) => {
			assert.ok(job, 'the internal AsyncJob is registered under its fullId');
			await job._processRecord({
				messageId: 'm-1',
				body: JSON.stringify({ Records: records }),
				attributes: { ApproximateReceiveCount: String(receiveCount), SentTimestamp: String(Date.now()) },
			});
		},
	};
}

/** One record of an S3 event notification message, with the fields S3 sends around the ones FileBucket reads. */
function s3Record(key: string, object: { size: number; versionId?: string }, eventName = 'ObjectCreated:Put') {
	return {
		eventVersion: '2.1',
		eventSource: 'aws:s3',
		eventName,
		s3: { bucket: { name: 'inbox' }, object: { key, eTag: 'abc', sequencer: '0055AED6DCD90281E5', ...object } },
	};
}

describe('FileBucket (aws runtime): onObjectCreated delivery', () => {
	test('an S3 notification record reaches the handler as a parsed event', async () => {
		const { calls, deliver } = deliverTo({ prefix: 'incoming/' });
		await deliver(
			[
				s3Record('incoming/my+report%281%29.csv', { size: 42, versionId: '3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY' }),
				s3Record('incoming/old.csv', { size: 0 }, 'ObjectRemoved:Delete'),
			],
			2,
		);
		assert.deepStrictEqual(calls, [
			{
				event: { path: 'incoming/my report(1).csv', size: 42, versionId: '3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY' },
				context: { receiveCount: 2 },
			},
		]);
	});

	test('a key that matches the suffix only in its URL-encoded form is dropped', async () => {
		// S3 filters on the encoded key: `report!` is `report%21`, which ends with `1`.
		const { calls, deliver } = deliverTo({ suffix: '1' });
		await deliver([s3Record('report%21', { size: 1 }), s3Record('report1', { size: 1 })]);
		assert.deepStrictEqual(
			calls.map((c) => c.event.path),
			['report1'],
		);
	});

	test('a folder marker is skipped and logged; the rest of the message still runs', async () => {
		const warnings: Array<Record<string, unknown> | undefined> = [];
		const logger = {
			debug: () => {},
			info: () => {},
			warn: (_message: string, context?: Record<string, unknown>) => {
				warnings.push(context);
			},
			error: () => {},
			child: () => logger,
		};
		const { calls, deliver } = deliverTo({}, { logger });
		// The S3 console's "Create folder" writes a zero-byte object whose key ends in `/`.
		await deliver([s3Record('photos/', { size: 0 }), s3Record('photos/a.jpg', { size: 3 })]);
		assert.deepStrictEqual(
			calls.map((c) => c.event.path),
			['photos/a.jpg'],
		);
		assert.deepStrictEqual(warnings, [{ path: 'photos/' }]);
	});

	test('a key FileBucket rejects still fails the delivery, so it retries and dead-letters', async () => {
		const { calls, deliver } = deliverTo({});
		for (const key of ['in/bad%0Akey.txt', 'bad%0Afolder/']) {
			await assert.rejects(deliver([s3Record(key, { size: 1 })]), { name: 'ValidationFailed' });
		}
		assert.strictEqual(calls.length, 0);
	});

	test('a wrapped bucket registers no consumer', () => {
		const { registered } = deliverTo({}, { bucket: FileBucket.fromExisting('existing-bucket') });
		assert.strictEqual(registered, false);
	});
});

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { test } from 'node:test';
import assert from 'node:assert';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { AsyncJob, AsyncJobErrors } from './index.mock.js';

// A retry can be between attempts with no handler running. Only a completed or
// dead-lettered entry is terminal. Keep a real deadline so a stuck job fails.
async function waitForJobs<T>({ _queue }: AsyncJob<T>, expected: number, expectedFailures = 0) {
	const deadline = performance.now() + 5_000;
	while (_queue.totalCompleted + _queue.failed.length < expected) {
		assert.ok(
			performance.now() < deadline,
			`expected ${expected} settled jobs, got ${_queue.totalCompleted} completed and ${_queue.failed.length} failed`,
		);
		await sleep(5);
	}
	assert.strictEqual(_queue.failed.length, expectedFailures);
	assert.strictEqual(_queue.totalCompleted, expected - expectedFailures);
}

test('AsyncJob - submit calls handler with payload and context', async () => {
	let receivedPayload: any ;
	let receivedCtx: any ;

	const job = new AsyncJob(null as any, 'test', {
		handler: async (payload: { msg: string }, ctx) => {
			receivedPayload = payload;
			receivedCtx = ctx;
		},
	});

	const { jobId } = await job.submit({ msg: 'hello' });
	await waitForJobs(job, 1);

	assert.deepStrictEqual(receivedPayload, { msg: 'hello' });
	assert.strictEqual(receivedCtx.jobId, jobId);
	assert.strictEqual(receivedCtx.receiveCount, 1);
	assert.ok(receivedCtx.sentAt, 'sentAt should be set');
});

test('AsyncJob - submit returns a jobId', async () => {
	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
	});

	const { jobId } = await job.submit({ x: 1 });
	assert.ok(typeof jobId === 'string');
	assert.ok(jobId.length > 0);
});

test('AsyncJob - submitBatch returns jobIds in order', async () => {
	const payloads: number[] = [];

	const job = new AsyncJob(null as any, 'test', {
		handler: async (payload: { n: number }) => {
			payloads.push(payload.n);
		},
	});

	const { jobIds } = await job.submitBatch([{ n: 1 }, { n: 2 }, { n: 3 }]);
	await waitForJobs(job, 3);

	assert.deepStrictEqual([...payloads].sort((a, b) => a - b), [1, 2, 3]);
	assert.strictEqual(jobIds.length, 3);
	assert.ok(jobIds.every(id => typeof id === 'string' && id.length > 0));
});

test('AsyncJob - submitBatch throws BatchEmpty for empty array', async () => {
	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
	});

	await assert.rejects(
		() => job.submitBatch([]),
		(err: Error) => {
			assert.strictEqual(err.name, AsyncJobErrors.BatchEmpty);
			assert.ok(err.message.includes('empty'));
			return true;
		}
	);
});

test('AsyncJob - submitBatch auto-chunks batches larger than 10', async () => {
	const received: number[] = [];

	const job = new AsyncJob(null as any, 'test', {
		handler: async (payload: { n: number }) => {
			received.push(payload.n);
		},
	});

	const items = Array.from({ length: 25 }, (_, i) => ({ n: i }));
	const { jobIds, failed } = await job.submitBatch(items);
	await waitForJobs(job, items.length);

	assert.strictEqual(jobIds.length, 25, 'a jobId per payload, no truncation');
	assert.ok(jobIds.every(id => typeof id === 'string' && id!.length > 0));
	assert.strictEqual(new Set(jobIds).size, 25, 'every jobId is unique');
	assert.deepStrictEqual(failed, []);
	assert.deepStrictEqual(received.sort((a, b) => a - b), items.map(i => i.n), 'every payload was processed');
});

test('AsyncJob - submitBatch rejects a batch over the soft cap with BatchTooLarge', async () => {
	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
	});

	await assert.rejects(
		() => job.submitBatch(Array.from({ length: 10_001 }, () => ({ n: 0 }))),
		(err: Error) => {
			assert.strictEqual(err.name, AsyncJobErrors.BatchTooLarge);
			return true;
		}
	);
});

test('AsyncJob - submit throws PayloadTooLarge for >256 KB', async () => {
	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
	});

	const hugePayload = { data: 'x'.repeat(300 * 1024) };

	await assert.rejects(
		() => job.submit(hugePayload),
		(err: Error) => {
			assert.strictEqual(err.name, AsyncJobErrors.PayloadTooLarge);
			assert.ok(err.message.includes('256 KB'));
			return true;
		}
	);
});

test('AsyncJob - retries on handler failure up to maxRetries', async () => {
	let attempts = 0;

	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {
			attempts++;
			throw new Error('fail');
		},
		maxRetries: 3,
	});

	await job.submit({ x: 1 });
	await waitForJobs(job, 1, 1);

	assert.strictEqual(attempts, 3, 'should have attempted exactly maxRetries times');
});

test('AsyncJob - handler succeeds on retry', async () => {
	let attempts = 0;
	let succeeded = false;

	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {
			attempts++;
			if (attempts < 3) throw new Error('not yet');
			succeeded = true;
		},
		maxRetries: 5,
	});

	await job.submit({ x: 1 });
	await waitForJobs(job, 1);

	assert.ok(succeeded, 'handler should have eventually succeeded');
	assert.strictEqual(attempts, 3);
});

test('AsyncJob - failed jobs appear in _queue.failed after exhausting retries', async () => {
	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {
			throw new Error('always fails');
		},
		maxRetries: 2,
	});

	await job.submit({ key: 'val' });
	await waitForJobs(job, 1, 1);

	assert.strictEqual(job._queue.failed.length, 1);
	assert.deepStrictEqual(job._queue.failed[0].payload, { key: 'val' });
	assert.strictEqual(job._queue.failed[0].receiveCount, 2);
	assert.ok(job._queue.failed[0].lastError?.includes('always fails'));
});

test('AsyncJob - tracks totalSubmitted and totalCompleted', async () => {
	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
	});

	await job.submit({ a: 1 });
	await job.submit({ a: 2 });
	await waitForJobs(job, 2);

	assert.strictEqual(job._queue.totalSubmitted, 2);
	assert.strictEqual(job._queue.totalCompleted, 2);
});

test('AsyncJob - submitBatch with exactly 10 items succeeds', async () => {
	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
	});

	const items = Array.from({ length: 10 }, (_, i) => ({ n: i }));
	const { jobIds } = await job.submitBatch(items);

	assert.strictEqual(jobIds.length, 10);
});

test('AsyncJob - jobId returned by submit is the key getStatus is looked up by', async () => {
	const job = new AsyncJob(null as any, 'test', {
		trackStatus: true,
		handler: async () => {},
	});

	const { jobId } = await job.submit({ x: 1 });

	const status = await job.getStatus(jobId);
	assert.ok(status, 'the id submit returned must resolve a status record');
	assert.strictEqual(status!.jobId, jobId);
});

test('AsyncJob - every jobId from submitBatch resolves its own status record', async () => {
	const job = new AsyncJob(null as any, 'test', {
		trackStatus: true,
		handler: async () => {},
	});

	const { jobIds } = await job.submitBatch(Array.from({ length: 12 }, (_, i) => ({ n: i })));

	for (const jobId of jobIds) {
		assert.ok(jobId, 'no null ids on a fully successful batch');
		const status = await job.getStatus(jobId!);
		assert.ok(status, `getStatus must resolve the id submitBatch returned (${jobId})`);
		assert.strictEqual(status!.jobId, jobId);
	}
});

// ---------------------------------------------------------------------------
// Phase 2: Schema validation
// ---------------------------------------------------------------------------

// Minimal StandardSchemaV1-compatible schema for testing (no Zod dependency)
function createTestSchema<T>(validate: (value: unknown) => { issues: { message: string }[] } | { value: T }) {
	return {
		'~standard': {
			version: 1 as const,
			vendor: 'test',
			validate: (v: unknown) => {
				const r = validate(v);
				if ('issues' in r) return { issues: r.issues, value: undefined as any };
				return { value: r.value, issues: undefined };
			},
		},
	};
}

test('AsyncJob - schema validation passes for valid payload on submit', async () => {
	let received = false;

	const schema = createTestSchema<{ name: string }>((value: any) => {
		if (typeof value?.name === 'string') return { value };
		return { issues: [{ message: 'name must be a string' }] };
	});

	const job = new AsyncJob(null as any, 'test', {
		handler: async () => { received = true; },
		schema,
	});

	await job.submit({ name: 'Alice' });
	await waitForJobs(job, 1);
	assert.ok(received, 'handler should have run for valid payload');
});

test('AsyncJob - schema validation rejects invalid payload on submit', async () => {
	const schema = createTestSchema<{ name: string }>((value: any) => {
		if (typeof value?.name === 'string') return { value };
		return { issues: [{ message: 'name must be a string' }] };
	});

	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
		schema,
	});

	await assert.rejects(
		() => job.submit({ name: 123 } as any),
		(err: Error) => {
			assert.strictEqual(err.name, AsyncJobErrors.ValidationFailed);
			assert.ok(err.message.includes('name must be a string'));
			return true;
		}
	);
});

test('AsyncJob - schema validation rejects invalid payload on submitBatch', async () => {
	const schema = createTestSchema<{ name: string }>((value: any) => {
		if (typeof value?.name === 'string') return { value };
		return { issues: [{ message: 'name must be a string' }] };
	});

	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
		schema,
	});

	await assert.rejects(
		() => job.submitBatch([{ name: 'ok' }, { name: 42 } as any]),
		(err: Error) => {
			assert.strictEqual(err.name, AsyncJobErrors.ValidationFailed);
			assert.ok(err.message.includes('name must be a string'));
			return true;
		}
	);
});

test('AsyncJob - schema validation passes for valid batch on submitBatch', async () => {
	const received: string[] = [];

	const schema = createTestSchema<{ name: string }>((value: any) => {
		if (typeof value?.name === 'string') return { value };
		return { issues: [{ message: 'name must be a string' }] };
	});

	const job = new AsyncJob(null as any, 'test', {
		handler: async (payload: { name: string }) => { received.push(payload.name); },
		schema,
	});

	await job.submitBatch([{ name: 'Alice' }, { name: 'Bob' }]);
	await waitForJobs(job, 2);
	assert.deepStrictEqual(received.sort(), ['Alice', 'Bob']);
});

// ---------------------------------------------------------------------------
// Phase 2: delaySeconds
// ---------------------------------------------------------------------------

test('AsyncJob - submit with delaySeconds defers handler execution', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
	let handlerRan = false;

	const job = new AsyncJob(null as any, 'test', {
		handler: async () => { handlerRan = true; },
	});

	await job.submit({ x: 1 }, { delaySeconds: 1 });

	t.mock.timers.tick(999);
	await setImmediate();
	assert.strictEqual(handlerRan, false, 'handler should not run before delay');
	assert.strictEqual(job._queue.delayed.length, 1);

	t.mock.timers.tick(1);
	await setImmediate();
	assert.strictEqual(handlerRan, true, 'handler should run after delay');
	assert.strictEqual(job._queue.totalCompleted, 1);
});

test('AsyncJob - submitBatch with delaySeconds defers all handlers', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
	const received: number[] = [];

	const job = new AsyncJob(null as any, 'test', {
		handler: async (payload: { n: number }) => { received.push(payload.n); },
	});

	await job.submitBatch([{ n: 1 }, { n: 2 }], { delaySeconds: 1 });

	t.mock.timers.tick(999);
	await setImmediate();
	assert.strictEqual(received.length, 0, 'handlers should not run before delay');
	assert.strictEqual(job._queue.delayed.length, 2);

	t.mock.timers.tick(1);
	await setImmediate();
	assert.deepStrictEqual(received.sort(), [1, 2], 'both payloads should be handled after the delay');
	assert.strictEqual(job._queue.totalCompleted, 2);
});

test('AsyncJob - delayed job appears in _queue.delayed before processing', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const job = new AsyncJob(null as any, 'test', {
		handler: async () => {},
	});

	await job.submit({ x: 1 }, { delaySeconds: 2 });

	assert.strictEqual(job._queue.delayed.length, 1, 'job should be in delayed queue');
	assert.ok(job._queue.delayed[0].delayedUntil, 'delayedUntil should be set');
});

// ---------------------------------------------------------------------------
// Phase 2: Console log format for delayed jobs
// ---------------------------------------------------------------------------

test('AsyncJob - delayed job logs correct format', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const logs: string[] = [];
	const originalLog = console.log;
	console.log = (...args: any[]) => { logs.push(args.join(' ')); };

	try {
		const job = new AsyncJob(null as any, 'delay-fmt', {
			handler: async () => {},
		});

		await job.submit({ x: 1 }, { delaySeconds: 60 });

		const submitLog = logs.find(l => l.includes('[AsyncJob:delay-fmt]') && l.includes('submitted'));
		assert.ok(submitLog, 'should have a submit log');
		assert.ok(submitLog!.includes('(delayed 60s)'), `log should contain "(delayed 60s)", got: ${submitLog}`);
	} finally {
		console.log = originalLog;
	}
});

test('AsyncJob - non-delayed job log does NOT contain delay suffix', async () => {
	const logs: string[] = [];
	const originalLog = console.log;
	console.log = (...args: any[]) => { logs.push(args.join(' ')); };

	try {
		const job = new AsyncJob(null as any, 'nodelay-fmt', {
			handler: async () => {},
		});

		await job.submit({ x: 1 });

		const submitLog = logs.find(l => l.includes('[AsyncJob:nodelay-fmt]') && l.includes('submitted'));
		assert.ok(submitLog, 'should have a submit log');
		assert.ok(!submitLog!.includes('delayed'), `non-delayed log should not mention delay, got: ${submitLog}`);
	} finally {
		console.log = originalLog;
	}
});

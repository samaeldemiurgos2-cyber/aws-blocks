// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import type { BedrockAgentRuntimeClient } from '@aws-sdk/client-bedrock-agent-runtime';
import { KnowledgeBase } from './index.aws.js';
import { QuietResetRetryStrategy } from './retry.js';

const ENV = {
	AWS_REGION: 'us-east-1',
	AWS_ACCESS_KEY_ID: 'test',
	AWS_SECRET_ACCESS_KEY: 'test',
	BLOCKS_TEST_RETRY_KB_ID: 'kb-test-123',
};
const THROTTLED = { errorType: 'THROTTLING' } as const;

type StandardToken = Parameters<QuietResetRetryStrategy['refreshRetryTokenForRetry']>[0];

let savedEnv: NodeJS.ProcessEnv;
beforeEach(() => {
	savedEnv = { ...process.env };
	Object.assign(process.env, ENV);
	// A named profile makes the SDK ignore the static keys.
	delete process.env.AWS_PROFILE;
	mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
});
afterEach(() => {
	mock.timers.reset();
	process.env = savedEnv;
});

const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function advance(ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed += 100) {
		mock.timers.tick(100);
		await settle();
	}
}

/** A knowledge base whose real SDK client talks to a server that throttles the next `throttles` calls. */
async function knowledgeBase(throttles: number) {
	const kb = new KnowledgeBase({ id: 'test' }, 'retry', { source: './knowledge' });
	const server = { calls: 0, throttles: 0 };
	(kb as unknown as { runtimeClient: BedrockAgentRuntimeClient }).runtimeClient.middlewareStack.add(
		() => async () => {
			if (++server.calls <= server.throttles) {
				throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
			}
			return { response: {}, output: { $metadata: {}, retrievalResults: [] } };
		},
		{ step: 'deserialize', priority: 'high' },
	);
	// The first call of a client reads files, which takes real time that the mocked clock does not wait for.
	await kb.retrieve('warm-up');
	server.calls = 0;
	server.throttles = throttles;
	return { kb, server };
}

describe('retrieve() after throttling', () => {
	test('a parallel burst is not delayed once 30 s have passed without a throttle', async () => {
		const { kb, server } = await knowledgeBase(1);
		const first = kb.retrieve('q');
		await advance(5_000);
		await first;
		await advance(26_000);

		server.calls = 1;
		const burst = Promise.all(Array.from({ length: 20 }, () => kb.retrieve('q')));
		await settle();
		assert.strictEqual(server.calls, 21, 'every call is sent without waiting');
		await burst;
	});

	test('a parallel burst 29 s after a throttle is still paced', async () => {
		const { kb, server } = await knowledgeBase(1);
		const first = kb.retrieve('q');
		await advance(5_000);
		await first;
		await advance(24_000);

		server.calls = 1;
		const burst = Promise.all(Array.from({ length: 20 }, () => kb.retrieve('q')));
		await settle();
		assert.ok(server.calls < 21, 'some calls wait for the rate limiter');
		await advance(20_000);
		await burst;
	});

	test('succeeds when the fourth attempt does', async () => {
		const { kb, server } = await knowledgeBase(3);
		const result = kb.retrieve('q');
		await advance(20_000);
		assert.deepStrictEqual(await result, []);
		assert.strictEqual(server.calls, 4);
	});
});

describe('QuietResetRetryStrategy', () => {
	/** Spends the whole retry budget on calls that never succeed. */
	async function spendBudget(strategy: QuietResetRetryStrategy) {
		const token = (await strategy.acquireInitialRetryToken('')) as StandardToken;
		const refresh = () =>
			strategy.refreshRetryTokenForRetry(token, THROTTLED).then(
				() => true,
				() => false,
			);
		const retries = Array.from({ length: 200 }, refresh);
		await advance(400_000);
		assert.ok((await Promise.all(retries)).includes(false), 'the budget is spent');
	}

	test('the retry budget is full again after the quiet period', async () => {
		const strategy = new QuietResetRetryStrategy(4);
		await spendBudget(strategy);

		const token = (await strategy.acquireInitialRetryToken('')) as StandardToken;
		const retry = strategy.refreshRetryTokenForRetry(token, THROTTLED);
		await Promise.all([retry, advance(5_000)]);
	});

	test('does not start over while calls still wait for the rate limiter', async () => {
		const strategy = new QuietResetRetryStrategy(4);
		const token = (await strategy.acquireInitialRetryToken('')) as StandardToken;
		await Promise.all([strategy.refreshRetryTokenForRetry(token, THROTTLED), advance(5_000)]);

		let sent = 0;
		const acquire = () => strategy.acquireInitialRetryToken('').then(() => sent++);
		const queued = Array.from({ length: 60 }, acquire);
		await advance(30_000);
		const before = sent;
		assert.ok(before < 60, 'calls are still queued');
		queued.push(acquire());
		await settle();
		assert.strictEqual(sent, before, 'the new call waits too');
		await advance(120_000);
		await Promise.all(queued);
	});
});

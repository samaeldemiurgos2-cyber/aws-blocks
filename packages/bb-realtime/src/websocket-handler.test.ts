// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the deployed WebSocket handler (`handleWebSocketEvent` in
 * index.aws.ts), driven through the handler the Realtime block registers.
 *
 * Under the default test conditions index.aws.ts resolves its KVStore
 * and AppSetting dependencies to their local mocks, so the connections table and
 * token secret live in `.cdk-blocks/local/data/`. Only the API Gateway Management API client
 * is stubbed, to capture what the handler posts to each connection.
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiGatewayManagementApiClient, GoneException } from '@aws-sdk/client-apigatewaymanagementapi';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { Scope, isBlocksError } from '@aws-cdk-blocks/core';
import { KVStore } from '@aws-cdk-blocks/bb-kv-store';
import { connectionsSchema, connectionsTableOptions } from './connections.js';
import { Realtime, RealtimeErrors } from './index.aws.js';
import type { GetChannelOptions } from './index.aws.js';

const DOMAIN = 'example.execute-api.us-east-1.amazonaws.com';
const STAGE = 'prod';

const anySchema: StandardSchemaV1<unknown> = {
	'~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) },
};

interface Posted {
	ConnectionId: string;
	Data: string;
}

const posted: Posted[] = [];
const originalSend = ApiGatewayManagementApiClient.prototype.send;
const originalCallbackUrl = process.env.BLOCKS_RT_CALLBACK_URL;

const scope = new Scope(`rt-ws-${Math.random().toString(36).slice(2)}`);
const rt = new Realtime(scope, 'rt', { namespaces: { chat: Realtime.namespace(anySchema) } });

/**
 * A fresh view of the handler's connections table: same fullId, so the same
 * `.cdk-blocks/local/data/` file. The mock loads the file when constructed, so build one per read.
 */
const connectionsOnDisk = () =>
	new KVStore(rt, 'connections', connectionsTableOptions);

/**
 * The store instance that the handler reads and writes. The mock keeps its items in memory once it has
 * loaded the file, so a write through another instance never reaches the handler. A ping for a connection
 * that does not exist makes the handler read its store once and write nothing; the instance comes from that read.
 */
async function handlerConnections(): Promise<ReturnType<typeof connectionsOnDisk>> {
	const seen: { store?: ReturnType<typeof connectionsOnDisk> } = {};
	const originalGet = KVStore.prototype.get;
	KVStore.prototype.get = function (this: ReturnType<typeof connectionsOnDisk>, ...args: unknown[]) {
		seen.store = this;
		return (originalGet as (...a: unknown[]) => Promise<unknown>).apply(this, args);
	} as unknown as typeof originalGet;
	try {
		await wsHandler()(messageEvent(newConnectionId(), { action: 'ping' }));
	} finally {
		KVStore.prototype.get = originalGet;
	}
	assert.ok(seen.store, 'the handler read its connections store');
	return seen.store;
}

function wsHandler(): (event: unknown) => Promise<{ statusCode: number }> {
	const handlers: Map<string, (event: unknown) => Promise<{ statusCode: number }>> =
		(globalThis as any).__BLOCKS_LAMBDA_EVENT_HANDLERS__;
	const handler = handlers.get(`blocks.websocket:${rt.fullId}`);
	assert.ok(handler, 'Realtime registers a blocks.websocket handler');
	return handler;
}

function connectEvent(connectionId: string, token: string) {
	return {
		requestContext: { eventType: 'CONNECT', connectionId, domainName: DOMAIN, stage: STAGE },
		queryStringParameters: { token },
	};
}

function messageEvent(connectionId: string, body: unknown) {
	return {
		requestContext: { eventType: 'MESSAGE', connectionId, domainName: DOMAIN, stage: STAGE },
		body: JSON.stringify(body),
	};
}

/** What the handler posted to `connectionId`, parsed. */
function repliesTo(connectionId: string): Array<{ type: string; channel?: string; message?: string; code?: string }> {
	return posted.filter(p => p.ConnectionId === connectionId).map(p => JSON.parse(p.Data));
}

async function channelRecords(connectionId: string): Promise<string[]> {
	const records = await Array.fromAsync(connectionsOnDisk().query({ where: { connectionId: { equals: connectionId } } }));
	return records.map(r => r.key.channel).sort();
}

let nextId = 0;
const newConnectionId = () => `conn-${process.pid}-${nextId++}`;

before(() => {
	process.env.BLOCKS_RT_CALLBACK_URL = `https://${DOMAIN}/${STAGE}`;
	ApiGatewayManagementApiClient.prototype.send = (async (command: { input: Posted }) => {
		posted.push(command.input);
		return {};
	}) as typeof originalSend;
});

after(() => {
	ApiGatewayManagementApiClient.prototype.send = originalSend;
	if (originalCallbackUrl === undefined) delete process.env.BLOCKS_RT_CALLBACK_URL;
	else process.env.BLOCKS_RT_CALLBACK_URL = originalCallbackUrl;
});

beforeEach(() => {
	posted.length = 0;
});

/** A connection that completed $connect with the channel's connect token. */
async function connected(channel = 'room-1', options?: GetChannelOptions) {
	// toJSON() is the wire descriptor a client receives.
	const json = (await rt.getChannel('chat', channel, options)).toJSON();
	const descriptor = { channel: json.channel, token: String(json.token), connectToken: String(json.connectToken) };
	const connectionId = newConnectionId();
	const res = await wsHandler()(connectEvent(connectionId, descriptor.connectToken));
	assert.strictEqual(res.statusCode, 200);
	return { connectionId, descriptor };
}

describe('WebSocket handler: subscribe', () => {
	it('subscribes with a channel token and delivers published messages', async () => {
		const { connectionId, descriptor } = await connected();
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'subscribe_success', channel: descriptor.channel }]);

		await rt.publish('chat', 'room-1', { text: 'hi' });
		assert.deepStrictEqual(repliesTo(connectionId).at(-1), { type: 'message', channel: descriptor.channel, data: { text: 'hi' } });
	});

	for (const [label, channel] of [
		['a number', 42],
		['an object', { toString: 'x' }],
		['an empty string', ''],
		['a path with no namespace', 'rt-ws/room-1'],
		['a path with no instance', '/chat/room-1'],
		['the connection record key', '__connection__'],
		['a path over 1024 bytes', `rt-ws/chat/${'x'.repeat(1024)}`],
	] as const) {
		it(`rejects ${label} as the channel and records nothing`, async () => {
			const { connectionId, descriptor } = await connected();
			await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel, token: descriptor.token }));
			assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'error', message: 'Invalid channel' }]);
			assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
		});
	}

	it('rejects a subscribe authorized only by the connect token', async () => {
		const { connectionId, descriptor } = await connected();
		const channel = `${rt.fullId}$connect/chat/room-1`;
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel, token: descriptor.connectToken }));
		assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'error', channel, message: 'Unauthorized: invalid or expired token' }]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	for (const [label, token] of [['a missing token', undefined], ['an empty token', ''], ['a token that is not a string', { a: 1 }]] as const) {
		it(`answers a subscribe with ${label} with Unauthorized, as the local server does`, async () => {
			const { connectionId, descriptor } = await connected();
			const res = await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token }));
			assert.strictEqual(res.statusCode, 200);
			assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'error', channel: descriptor.channel, message: 'Unauthorized: missing token' }]);
			assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
		});
	}
});

/** A connections-table key as the tests below track it. */
const indexKey = (r: { connectionId?: unknown; channel?: unknown }) => `${String(r.connectionId)} ${String(r.channel)}`;

type IndexEntry = { key: Record<string, unknown>; value: Record<string, unknown> };
type QueryFn = (options: unknown) => AsyncIterable<IndexEntry>;

/**
 * Run `fn` with a channel-index that lags the table the way a DynamoDB GSI does: `publish()`
 * finds a channel's subscribers there, but DynamoDB updates the index after the table write, so
 * an index query sees a record only `lagMs` after its put.
 */
async function withLaggingChannelIndex(lagMs: number, fn: () => Promise<void>): Promise<void> {
	const visibleAt = new Map<string, number>();
	const originalPut = KVStore.prototype.put;
	const originalQuery = KVStore.prototype.query;
	KVStore.prototype.put = function (this: unknown, key: Record<string, unknown>, ...rest: unknown[]) {
		visibleAt.set(indexKey(key), Date.now() + lagMs);
		return (originalPut as (...args: unknown[]) => Promise<void>).call(this, key, ...rest);
	} as unknown as typeof originalPut;
	KVStore.prototype.query = function (this: unknown, options: { index?: string }) {
		const entries = (originalQuery as unknown as QueryFn).call(this, options);
		if (options.index !== 'channel-index') return entries;
		return (async function* () {
			for await (const entry of entries) if ((visibleAt.get(indexKey(entry.key)) ?? 0) <= Date.now()) yield entry;
		})();
	} as unknown as typeof originalQuery;
	try {
		await fn();
	} finally {
		KVStore.prototype.put = originalPut;
		KVStore.prototype.query = originalQuery;
	}
}

/**
 * Run `fn` with every channel-index query answered by `lookup()` instead of the table, passing it
 * the number of channel-index queries made so far.
 */
async function withChannelIndexLookup(
	lookup: () => AsyncIterable<IndexEntry>,
	fn: (lookups: () => number) => Promise<void>,
): Promise<void> {
	let count = 0;
	const originalQuery = KVStore.prototype.query;
	KVStore.prototype.query = function (this: unknown, options: { index?: string }) {
		if (options.index !== 'channel-index') return (originalQuery as unknown as QueryFn).call(this, options);
		count++;
		return lookup();
	} as unknown as typeof originalQuery;
	try {
		await fn(() => count);
	} finally {
		KVStore.prototype.query = originalQuery;
	}
}

/** Run `fn` with console.warn captured; returns what it warned. */
async function capturingWarnings(fn: () => Promise<void>): Promise<string[]> {
	const warnings: string[] = [];
	const originalWarn = console.warn;
	console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
	try {
		await fn();
	} finally {
		console.warn = originalWarn;
	}
	return warnings;
}

/** What a modeled channel-index shows for one connection and channel: a write's sequence number, or 0 for nothing. */
interface ReplicatedIndex {
	visibleWrite(connectionId: string, channel: string): number;
	lastPut(connectionId: string, channel: string): number;
}

/**
 * Run `fn` with a channel-index that follows the table the way a GSI does: each put reaches it
 * `putLagMs` after the write and each delete `deleteLagMs` after, applied in write order, so until
 * a later write arrives a query sees what the earlier writes left (including a deleted record).
 */
async function withReplicatedChannelIndex(
	{ putLagMs, deleteLagMs }: { putLagMs: number; deleteLagMs: number },
	fn: (index: ReplicatedIndex) => Promise<void>,
): Promise<void> {
	let seq = 0;
	const writes = new Map<string, Array<{ seq: number; at: number; item: Record<string, unknown> | null }>>();
	const keyOf = (connectionId: unknown, channel: unknown) => indexKey({ connectionId, channel });
	const record = (key: string, lagMs: number, item: Record<string, unknown> | null) => {
		const list = writes.get(key) ?? [];
		list.push({ seq: ++seq, at: Date.now() + lagMs, item });
		writes.set(key, list);
	};
	const visible = (key: string) =>
		(writes.get(key) ?? []).filter(w => w.at <= Date.now()).reduce<{ seq: number; item: Record<string, unknown> | null } | undefined>(
			(latest, w) => (latest && latest.seq > w.seq ? latest : w),
			undefined,
		);
	const originalPut = KVStore.prototype.put;
	const originalDelete = KVStore.prototype.delete;
	const originalQuery = KVStore.prototype.query;
	KVStore.prototype.put = function (this: unknown, key: Record<string, unknown>, value: Record<string, unknown>, ...rest: unknown[]) {
		record(keyOf(key.connectionId, key.channel), putLagMs, { ...value, ...key });
		return (originalPut as (...args: unknown[]) => Promise<void>).call(this, key, value, ...rest);
	} as unknown as typeof originalPut;
	KVStore.prototype.delete = function (this: unknown, key: Record<string, unknown>, ...rest: unknown[]) {
		record(keyOf(key.connectionId, key.channel), deleteLagMs, null);
		return (originalDelete as (...args: unknown[]) => Promise<void>).call(this, key, ...rest);
	} as unknown as typeof originalDelete;
	KVStore.prototype.query = function (
		this: unknown,
		options: { index?: string; where: { channel?: { equals?: unknown }; connectionId?: { equals?: unknown } } },
	) {
		if (options.index !== 'channel-index') return (originalQuery as unknown as QueryFn).call(this, options);
		const channel = options.where.channel?.equals;
		const connectionId = options.where.connectionId?.equals;
		const shown: IndexEntry[] = [...writes.keys()]
			.map(key => visible(key)?.item)
			.filter((item): item is Record<string, unknown> =>
				!!item && item.channel === channel && (connectionId === undefined || item.connectionId === connectionId))
			.map(item => ({ key: { connectionId: item.connectionId, channel: item.channel }, value: item }));
		return (async function* () { yield* shown; })();
	} as unknown as typeof originalQuery;
	try {
		await fn({
			visibleWrite: (connectionId, channel) => {
				const shown = visible(keyOf(connectionId, channel));
				return shown?.item ? shown.seq : 0;
			},
			lastPut: (connectionId, channel) => (writes.get(keyOf(connectionId, channel)) ?? []).filter(w => w.item).at(-1)?.seq ?? 0,
		});
	} finally {
		KVStore.prototype.put = originalPut;
		KVStore.prototype.delete = originalDelete;
		KVStore.prototype.query = originalQuery;
	}
}

describe('WebSocket handler: subscribe confirmation and the channel index', () => {
	it('confirms a subscribe only once publish() can find it, so the first publish after it is delivered', async () => {
		await withLaggingChannelIndex(300, async () => {
			const { connectionId, descriptor } = await connected('room-lag');
			await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
			assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'subscribe_success', channel: descriptor.channel }]);

			// What a client does as soon as `established` resolves.
			await rt.publish('chat', 'room-lag', { text: 'first' });
			assert.deepStrictEqual(repliesTo(connectionId).at(-1), { type: 'message', channel: descriptor.channel, data: { text: 'first' } });
		});
	});

	it('on a re-subscribe, waits for this subscribe\'s record, not the previous one the index still shows', async () => {
		await withReplicatedChannelIndex({ putLagMs: 600, deleteLagMs: 250 }, async (index) => {
			const { connectionId, descriptor } = await connected('room-again');
			const subscribe = () => wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
			await subscribe();
			// Unsubscribe, then subscribe again at once, as createChat does before it resumes a turn.
			await wsHandler()(messageEvent(connectionId, { action: 'unsubscribe', channel: descriptor.channel }));
			const shownWhenConfirmed: number[] = [];
			const send = ApiGatewayManagementApiClient.prototype.send;
			ApiGatewayManagementApiClient.prototype.send = function (this: ApiGatewayManagementApiClient, command: { input: Posted }) {
				if (JSON.parse(command.input.Data).type === 'subscribe_success') shownWhenConfirmed.push(index.visibleWrite(connectionId, descriptor.channel));
				return (send as (c: unknown) => Promise<unknown>).call(this, command);
			} as typeof send;
			try {
				await subscribe();
			} finally {
				ApiGatewayManagementApiClient.prototype.send = send;
			}
			assert.deepStrictEqual(shownWhenConfirmed, [index.lastPut(connectionId, descriptor.channel)], 'confirmed once the index shows the new record');

			// Real time on purpose: publish once the unsubscribe's delete has reached the index, as a
			// resumed turn's chunks do a moment after the confirmation.
			await delay(300);
			await rt.publish('chat', 'room-again', { text: 'resumed' });
			assert.deepStrictEqual(repliesTo(connectionId).at(-1), { type: 'message', channel: descriptor.channel, data: { text: 'resumed' } });
		});
	});

	it('still confirms, with a warning, a subscribe the index has not shown after its wait', async () => {
		const warnings = await capturingWarnings(() => withLaggingChannelIndex(Number.POSITIVE_INFINITY, async () => {
			const { connectionId, descriptor } = await connected('room-never');
			const started = Date.now();
			await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
			assert.ok(Date.now() - started < 5000, 'the wait is bounded');
			assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'subscribe_success', channel: descriptor.channel }]);
		}));
		assert.ok(warnings.some(w => /without seeing it on channel-index \(not visible after 3000ms\)/.test(w)), 'the late index is reported');
	});

	it('confirms, with a warning, a subscribe whose channel-index lookup fails after the record was written', async () => {
		const throttled = Object.assign(new Error('The level of configured provisioned throughput for the index was exceeded.'), {
			name: 'ProvisionedThroughputExceededException',
		});
		const warnings = await capturingWarnings(() => withChannelIndexLookup(
			// What the store's query does once the SDK has given up retrying the throttled read.
			() => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(throttled) }) }),
			async () => {
				const { connectionId, descriptor } = await connected('room-throttled');
				const res = await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
				assert.strictEqual(res.statusCode, 200);
				assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__', descriptor.channel].sort(), 'the subscription was recorded');
				assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'subscribe_success', channel: descriptor.channel }]);
			},
		));
		assert.ok(warnings.some(w => /the lookup failed \(ProvisionedThroughputExceededException: /.test(w)), 'the failed lookup is reported');
	});

	it('confirms within its budget when a channel-index lookup never answers, and stops looking', { timeout: 10_000 }, async () => {
		const never: AsyncIterable<IndexEntry> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }) };
		const warnings = await capturingWarnings(() => withChannelIndexLookup(() => never, async (lookups) => {
			const { connectionId, descriptor } = await connected('room-hung');
			const started = Date.now();
			await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
			const elapsed = Date.now() - started;
			assert.ok(elapsed >= 2900 && elapsed < 4000, `confirmed at the 3000 ms budget (after ${elapsed} ms)`);
			assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'subscribe_success', channel: descriptor.channel }]);
			assert.strictEqual(lookups(), 1, 'one lookup, abandoned at the deadline');
			// Real time on purpose: a poll left running in the background would show up as more lookups.
			await delay(500);
			assert.strictEqual(lookups(), 1, 'nothing keeps polling after the confirmation');
		}));
		assert.ok(warnings.some(w => /without seeing it on channel-index \(not visible after 3000ms\)/.test(w)), 'the timeout is reported');
	});
});

describe('Realtime (AWS runtime): same-process subscribers', () => {
	it('each get their own copy of a published message, in its wire form', async () => {
		const seen: unknown[] = [];
		const unsubscribeFirst = rt.subscribe('chat', 'copies', (msg) => {
			seen.push(structuredClone(msg));
			(msg as { tags: string[] }).tags.push('first');
		});
		const unsubscribeSecond = rt.subscribe('chat', 'copies', (msg) => { seen.push(structuredClone(msg)); });
		const published = { tags: ['a'], at: new Date(0) };
		try {
			await rt.publish('chat', 'copies', published);
		} finally {
			unsubscribeFirst();
			unsubscribeSecond();
		}

		const wire = { tags: ['a'], at: '1970-01-01T00:00:00.000Z' };
		assert.deepStrictEqual(seen, [wire, wire]);
		assert.deepStrictEqual(published, { tags: ['a'], at: new Date(0) });
	});
});

describe('WebSocket handler: channel token scope', () => {
	it('an exact token subscribes to its own channel', async () => {
		const { connectionId, descriptor } = await connected('room-a', { scope: 'exact' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'subscribe_success', channel: descriptor.channel }]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__', descriptor.channel]);
	});

	it('an exact token is refused for a sub-channel', async () => {
		const { connectionId, descriptor } = await connected('room-a', { scope: 'exact' });
		const channel = `${descriptor.channel}/b`;
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel, token: descriptor.token }));
		assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'error', channel, message: 'Unauthorized: invalid or expired token' }]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('a default (subtree) token still subscribes to a sub-channel', async () => {
		const { connectionId, descriptor } = await connected('room-a');
		const channel = `${descriptor.channel}/b`;
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel, token: descriptor.token }));
		assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'subscribe_success', channel }]);
	});

	it('getChannel() rejects an unknown scope value', async () => {
		await assert.rejects(
			() => rt.getChannel('chat', 'room-a', { scope: 'all' as unknown as 'exact' }),
			(e: unknown) => isBlocksError(e, RealtimeErrors.ValidationFailed),
		);
	});
});

describe('Realtime (AWS runtime): channel name grammar', () => {
	for (const name of ['', '/a', 'a/', 'a//b', '.', '..', 'a/../b']) {
		it(`publish(), subscribe() and getChannel() reject ${JSON.stringify(name)}`, async () => {
			const isInvalid = (e: unknown) => isBlocksError(e, RealtimeErrors.ValidationFailed);
			await assert.rejects(() => rt.publish('chat', name, {}), isInvalid);
			assert.throws(() => rt.subscribe('chat', name, () => {}), isInvalid);
			await assert.rejects(() => rt.getChannel('chat', name), isInvalid);
		});
	}

	it('rejects undefined as a channel name', async () => {
		const isInvalid = (e: unknown) => isBlocksError(e, RealtimeErrors.ValidationFailed);
		const name = undefined as unknown as string;
		await assert.rejects(() => rt.publish('chat', name, {}), isInvalid);
		assert.throws(() => rt.subscribe('chat', name, () => {}), isInvalid);
		await assert.rejects(() => rt.getChannel('chat', name), isInvalid);
	});
});

describe('WebSocket handler: unsubscribe', () => {
	it('removes a subscription', async () => {
		const { connectionId, descriptor } = await connected();
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__', descriptor.channel].sort());

		await wsHandler()(messageEvent(connectionId, { action: 'unsubscribe', channel: descriptor.channel }));
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('does not remove the connection record', async () => {
		const { connectionId } = await connected();
		await wsHandler()(messageEvent(connectionId, { action: 'unsubscribe', channel: '__connection__' }));
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('ignores a non-string channel without touching the connections table', async () => {
		const { connectionId } = await connected();
		// The mock table accepts any sort key and would just delete nothing, so check
		// that the handler never calls delete() for this connection.
		const deletedFor: string[] = [];
		const originalDelete = KVStore.prototype.delete;
		KVStore.prototype.delete = function (this: InstanceType<typeof KVStore>, key: Record<string, unknown>, ...rest: unknown[]) {
			if (key.connectionId === connectionId) deletedFor.push(String(key.connectionId));
			return (originalDelete as (...args: unknown[]) => Promise<void>).call(this, key, ...rest);
		} as unknown as typeof originalDelete;
		try {
			const res = await wsHandler()(messageEvent(connectionId, { action: 'unsubscribe', channel: { S: 'x' } }));
			assert.strictEqual(res.statusCode, 200);
		} finally {
			KVStore.prototype.delete = originalDelete;
		}
		assert.deepStrictEqual(deletedFor, []);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});
});

describe('connections table: one schema for synth and run time', () => {
	const issuePaths = (value: unknown) => {
		const result = connectionsSchema['~standard'].validate(value) as { issues?: Array<{ path?: unknown[] }> };
		return (result.issues ?? []).map((issue) => issue.path);
	};

	it('rejects a number in a string field and a string in a number field, at the path of the field', () => {
		// KVStore reads the DynamoDB type of a key field from these issues, in every layer.
		assert.deepStrictEqual(issuePaths({ connectionId: 0 }), [['connectionId']]);
		assert.deepStrictEqual(issuePaths({ channel: 1 }), [['channel']]);
		assert.deepStrictEqual(issuePaths({ expiresAt: 'soon' }), [['expiresAt']]);
		assert.deepStrictEqual(issuePaths({ connectionId: 'c', channel: 'ch', expiresAt: 1 }), []);
	});

	it('the store refuses a number where the table has a string key', async () => {
		const store = connectionsOnDisk();
		await assert.rejects(
			store.get({ connectionId: 1, channel: 'ch' } as never),
			(e: Error) => e.name === 'InvalidQueryException' && /'connectionId' must be a string/.test(e.message),
		);
	});

	it('the options name the key, the index and the expiry field that the CDK entry provisions', () => {
		assert.deepStrictEqual(connectionsTableOptions.key, { partitionKey: 'connectionId', sortKey: 'channel' });
		assert.deepStrictEqual(connectionsTableOptions.indexes, {
			'channel-index': { partitionKey: 'channel', sortKey: 'connectionId' },
		});
		assert.strictEqual(connectionsTableOptions.ttl, 'expiresAt');
	});
});

describe('WebSocket handler: principal binding', () => {
	it('subscribes a user-bound channel token on a connection opened with the same user', async () => {
		const { connectionId, descriptor } = await connected('bound-1', { principal: 'user-a' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'subscribe_success', channel: descriptor.channel }]);
	});

	it("refuses user-a's channel token on user-b's connection", async () => {
		const a = (await rt.getChannel('chat', 'bound-2', { principal: 'user-a' })).toJSON();
		const b = (await rt.getChannel('chat', 'bound-2', { principal: 'user-b' })).toJSON();
		const connectionId = newConnectionId();
		assert.strictEqual((await wsHandler()(connectEvent(connectionId, String(b.connectToken)))).statusCode, 200);
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: a.channel, token: a.token }));
		assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'error', channel: a.channel, message: 'Unauthorized: invalid or expired token' }]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('refuses a user-bound channel token on a connection opened without a user', async () => {
		const bound = (await rt.getChannel('chat', 'bound-3', { principal: 'user-a' })).toJSON();
		const unbound = (await rt.getChannel('chat', 'bound-3')).toJSON();
		const connectionId = newConnectionId();
		await wsHandler()(connectEvent(connectionId, String(unbound.connectToken)));
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: bound.channel, token: bound.token }));
		assert.strictEqual(repliesTo(connectionId)[0]?.type, 'error');
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it("refuses an unbound channel token on a user's connection", async () => {
		const bound = (await rt.getChannel('chat', 'bound-4', { principal: 'user-a' })).toJSON();
		const unbound = (await rt.getChannel('chat', 'bound-4')).toJSON();
		const connectionId = newConnectionId();
		await wsHandler()(connectEvent(connectionId, String(bound.connectToken)));
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: unbound.channel, token: unbound.token }));
		assert.strictEqual(repliesTo(connectionId)[0]?.type, 'error');
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('refuses a subscribe on a connection that never connected', async () => {
		const descriptor = (await rt.getChannel('chat', 'bound-5')).toJSON();
		const connectionId = newConnectionId();
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		assert.strictEqual(repliesTo(connectionId)[0]?.type, 'error');
		assert.deepStrictEqual(await channelRecords(connectionId), []);
	});

	for (const principal of ['', 'x'.repeat(257)]) {
		it(`getChannel() rejects the principal ${JSON.stringify(principal.slice(0, 8))} (${principal.length} chars)`, async () => {
			await assert.rejects(
				() => rt.getChannel('chat', 'bound-6', { principal }),
				(e: unknown) => isBlocksError(e, RealtimeErrors.ValidationFailed),
			);
		});
	}

	it('records the token details a ping needs on the subscription', async () => {
		const { connectionId, descriptor } = await connected('bound-7', { principal: 'user-a' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		const record = await connectionsOnDisk().get({ connectionId, channel: descriptor.channel });
		assert.strictEqual(record?.principal, 'user-a');
		assert.ok(record?.tokenExp && record.tokenExp > Math.floor(Date.now() / 1000));
		assert.ok(record?.tokenIat);
		assert.ok(record?.tokenId);
	});
});

describe('WebSocket handler: channel path grammar', () => {
	for (const suffix of ['/..', '/../x', '/./x', '//x', '/..//x']) {
		it(`rejects a subscribe to a path ending in ${JSON.stringify(suffix)}`, async () => {
			const { connectionId, descriptor } = await connected('trav');
			const channel = `${descriptor.channel}${suffix}`;
			await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel, token: descriptor.token }));
			assert.deepStrictEqual(repliesTo(connectionId), [{ type: 'error', message: 'Invalid channel' }]);
			assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
		});
	}
});

/** Run `fn` with the clock `seconds` ahead, as if that much time had passed. */
async function withClockAdvanced<T>(seconds: number, fn: () => Promise<T>): Promise<T> {
	const realNow = Date.now;
	Date.now = () => realNow() + seconds * 1000;
	try {
		return await fn();
	} finally {
		Date.now = realNow;
	}
}

describe('WebSocket handler: ping re-checks subscriptions', () => {
	async function subscribed(channel: string, principal?: string) {
		const { connectionId, descriptor } = await connected(channel, principal === undefined ? undefined : { principal });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		posted.length = 0;
		return { connectionId, descriptor };
	}

	it('keeps a subscription whose token is still valid', async () => {
		const { connectionId, descriptor } = await subscribed('ping-ok', 'user-a');
		await wsHandler()(messageEvent(connectionId, { action: 'ping' }));
		assert.deepStrictEqual(repliesTo(connectionId), []);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__', descriptor.channel].sort());
	});

	it('drops a subscription whose token has expired and tells the client', async () => {
		const { connectionId, descriptor } = await subscribed('ping-expired', 'user-a');
		await withClockAdvanced(3700, () => wsHandler()(messageEvent(connectionId, { action: 'ping' })));
		assert.deepStrictEqual(repliesTo(connectionId), [
			{ type: 'error', channel: descriptor.channel, code: 'token_expired', message: 'Unauthorized: token expired' },
		]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('drops a subscription that has no token details (written before they were kept)', async () => {
		const { connectionId } = await connected('ping-legacy');
		await (await handlerConnections()).put({ connectionId, channel: 'legacy/ns/room' }, { expiresAt: Math.floor(Date.now() / 1000) + 3600 });
		await wsHandler()(messageEvent(connectionId, { action: 'ping' }));
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('drops only the subscriptions that fail', async () => {
		const first = await subscribed('ping-mixed-old', 'user-a');
		// A second subscription made half an hour later outlives the first one's token.
		const later = await withClockAdvanced(1800, async () => {
			const descriptor = (await rt.getChannel('chat', 'ping-mixed-new', { principal: 'user-a' })).toJSON();
			await wsHandler()(messageEvent(first.connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
			return descriptor;
		});
		posted.length = 0;
		await withClockAdvanced(3700, () => wsHandler()(messageEvent(first.connectionId, { action: 'ping' })));
		assert.deepStrictEqual(await channelRecords(first.connectionId), ['__connection__', later.channel].sort());
		assert.deepStrictEqual(repliesTo(first.connectionId).map(r => [r.channel, r.code]), [[first.descriptor.channel, 'token_expired']]);
	});
});

describe('WebSocket handler: revokeAccess()', () => {
	it('refuses a subscribe with a handle minted before the revocation', async () => {
		const { connectionId, descriptor } = await connected('rev-1', { principal: 'rev-user-1' });
		await rt.revokeAccess('rev-user-1');
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		assert.deepStrictEqual(repliesTo(connectionId), [
			{ type: 'error', channel: descriptor.channel, code: 'access_revoked', message: 'Unauthorized: access revoked' },
		]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('refuses a connection opened with a connect token minted before the revocation', async () => {
		const descriptor = (await rt.getChannel('chat', 'rev-2', { principal: 'rev-user-2' })).toJSON();
		await rt.revokeAccess('rev-user-2');
		const res = await wsHandler()(connectEvent(newConnectionId(), String(descriptor.connectToken)));
		assert.strictEqual(res.statusCode, 403);
	});

	it('ends a live subscription on the next ping', async () => {
		const { connectionId, descriptor } = await connected('rev-3', { principal: 'rev-user-3' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		posted.length = 0;
		await rt.revokeAccess('rev-user-3');
		await wsHandler()(messageEvent(connectionId, { action: 'ping' }));
		assert.deepStrictEqual(repliesTo(connectionId), [
			{ type: 'error', channel: descriptor.channel, code: 'access_revoked', message: 'Unauthorized: access revoked' },
		]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('does not affect another user, or handles minted after the revocation', async () => {
		const other = await connected('rev-4', { principal: 'rev-other' });
		await wsHandler()(messageEvent(other.connectionId, { action: 'subscribe', channel: other.descriptor.channel, token: other.descriptor.token }));
		await rt.revokeAccess('rev-user-4');
		await new Promise(resolve => setTimeout(resolve, 1100));
		const fresh = await connected('rev-4', { principal: 'rev-user-4' });
		await wsHandler()(messageEvent(fresh.connectionId, { action: 'subscribe', channel: fresh.descriptor.channel, token: fresh.descriptor.token }));
		assert.strictEqual(repliesTo(fresh.connectionId).at(-1)?.type, 'subscribe_success');
		posted.length = 0;
		await wsHandler()(messageEvent(other.connectionId, { action: 'ping' }));
		assert.deepStrictEqual(repliesTo(other.connectionId), []);
	});

	it('stores the revocation in the connections table, apart from connection records', async () => {
		await rt.revokeAccess('rev-user-5');
		const record = await connectionsOnDisk().get({ connectionId: 'revoked#rev-user-5', channel: '__revoked__' });
		assert.ok(record?.revokedAt);
		assert.ok(record.expiresAt > record.revokedAt);
	});

	it('rejects an invalid principal', async () => {
		await assert.rejects(() => rt.revokeAccess(''), (e: unknown) => isBlocksError(e, RealtimeErrors.ValidationFailed));
		await assert.rejects(() => rt.revokeAccess(undefined as unknown as string), (e: unknown) => isBlocksError(e, RealtimeErrors.ValidationFailed));
	});
});

describe('WebSocket handler: publish enforces expiry and revocation without a ping', () => {
	const messagesTo = (connectionId: string) => repliesTo(connectionId).filter(r => r.type === 'message');

	it('delivers to a live subscription', async () => {
		const { connectionId, descriptor } = await connected('fan-live', { principal: 'fan-user-0' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		await rt.publish('chat', 'fan-live', { n: 1 });
		assert.strictEqual(messagesTo(connectionId).length, 1);
	});

	it('does not deliver to a subscription revoked since it was made, and keeps its record for the next ping', async () => {
		const { connectionId, descriptor } = await connected('fan-revoked', { principal: 'fan-user-1' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		await rt.revokeAccess('fan-user-1');
		posted.length = 0;
		await rt.publish('chat', 'fan-revoked', { n: 1 });
		assert.deepStrictEqual(messagesTo(connectionId), []);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__', descriptor.channel].sort());
	});

	it('does not deliver to a subscription whose token has expired, and keeps its record for the next ping', async () => {
		const { connectionId, descriptor } = await connected('fan-expired', { principal: 'fan-user-2' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		posted.length = 0;
		await withClockAdvanced(3700, () => rt.publish('chat', 'fan-expired', { n: 1 }));
		assert.deepStrictEqual(messagesTo(connectionId), []);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__', descriptor.channel].sort());
	});

	it('does not deliver to a subscription record without token details', async () => {
		const { connectionId, descriptor } = await connected('fan-legacy');
		await (await handlerConnections()).put({ connectionId, channel: descriptor.channel }, { expiresAt: Math.floor(Date.now() / 1000) + 3600 });
		await rt.publish('chat', 'fan-legacy', { n: 1 });
		assert.deepStrictEqual(messagesTo(connectionId), []);
	});

	it('still delivers to other users on the same channel', async () => {
		const a = await connected('fan-shared', { principal: 'fan-user-3' });
		const b = await connected('fan-shared', { principal: 'fan-user-4' });
		for (const c of [a, b]) await wsHandler()(messageEvent(c.connectionId, { action: 'subscribe', channel: c.descriptor.channel, token: c.descriptor.token }));
		await rt.revokeAccess('fan-user-3');
		posted.length = 0;
		await rt.publish('chat', 'fan-shared', { n: 1 });
		assert.deepStrictEqual(messagesTo(a.connectionId), []);
		assert.strictEqual(messagesTo(b.connectionId).length, 1);
	});
});

// publish() skips an ended subscription without deleting it, so the connection's
// next ping still finds the record and tells the client why it ended.
describe('WebSocket handler: a subscription skipped by publish is ended by the next ping', () => {
	const messagesTo = (connectionId: string) => repliesTo(connectionId).filter(r => r.type === 'message');

	it('tells the client its token expired', async () => {
		const { connectionId, descriptor } = await connected('fan-ping-expired', { principal: 'fan-ping-user-1' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		posted.length = 0;
		await withClockAdvanced(3700, async () => {
			await rt.publish('chat', 'fan-ping-expired', { n: 1 });
			assert.deepStrictEqual(messagesTo(connectionId), []);
			await wsHandler()(messageEvent(connectionId, { action: 'ping' }));
		});
		assert.deepStrictEqual(repliesTo(connectionId), [
			{ type: 'error', channel: descriptor.channel, code: 'token_expired', message: 'Unauthorized: token expired' },
		]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});

	it('tells the client its access was revoked', async () => {
		const { connectionId, descriptor } = await connected('fan-ping-revoked', { principal: 'fan-ping-user-2' });
		await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
		await rt.revokeAccess('fan-ping-user-2');
		posted.length = 0;
		await rt.publish('chat', 'fan-ping-revoked', { n: 1 });
		assert.deepStrictEqual(messagesTo(connectionId), []);
		await wsHandler()(messageEvent(connectionId, { action: 'ping' }));
		assert.deepStrictEqual(repliesTo(connectionId), [
			{ type: 'error', channel: descriptor.channel, code: 'access_revoked', message: 'Unauthorized: access revoked' },
		]);
		assert.deepStrictEqual(await channelRecords(connectionId), ['__connection__']);
	});
});

// A client can disconnect while its subscribe is in flight; API Gateway then
// answers the reply with GoneException (410). The handler must not fail the invocation.
describe('WebSocket handler: a reply to a connection that is gone', () => {
	/** Make every post to `connectionId` fail as API Gateway does once the client has left. */
	async function withConnectionGone(connectionId: string, fn: () => Promise<void>): Promise<void> {
		const stubbedSend = ApiGatewayManagementApiClient.prototype.send;
		ApiGatewayManagementApiClient.prototype.send = (async (command: { input: Posted }) => {
			if (command.input.ConnectionId === connectionId) {
				throw new GoneException({ message: 'Gone', $metadata: { httpStatusCode: 410 } });
			}
			posted.push(command.input);
			return {};
		}) as typeof originalSend;
		try {
			await fn();
		} finally {
			ApiGatewayManagementApiClient.prototype.send = stubbedSend;
		}
	}

	it('ignores it for a subscribe_success reply', async () => {
		const { connectionId, descriptor } = await connected('gone-success');
		await withConnectionGone(connectionId, async () => {
			const res = await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token }));
			assert.strictEqual(res.statusCode, 200);
		});
	});

	it('ignores it for an Invalid channel reply', async () => {
		const { connectionId, descriptor } = await connected('gone-invalid');
		await withConnectionGone(connectionId, async () => {
			const res = await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: '', token: descriptor.token }));
			assert.strictEqual(res.statusCode, 200);
		});
	});

	it('ignores it for a missing-token reply', async () => {
		const { connectionId, descriptor } = await connected('gone-missing');
		await withConnectionGone(connectionId, async () => {
			const res = await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel }));
			assert.strictEqual(res.statusCode, 200);
		});
	});

	it('ignores it for an invalid-token reply', async () => {
		const { connectionId, descriptor } = await connected('gone-invalid-token');
		await withConnectionGone(connectionId, async () => {
			const res = await wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.connectToken }));
			assert.strictEqual(res.statusCode, 200);
		});
	});

	it('still fails the invocation for any other error', async () => {
		const { connectionId, descriptor } = await connected('gone-other');
		const stubbedSend = ApiGatewayManagementApiClient.prototype.send;
		ApiGatewayManagementApiClient.prototype.send = (async () => {
			throw new Error('throttled');
		}) as typeof originalSend;
		try {
			await assert.rejects(
				wsHandler()(messageEvent(connectionId, { action: 'subscribe', channel: descriptor.channel, token: descriptor.token })),
				/throttled/,
			);
		} finally {
			ApiGatewayManagementApiClient.prototype.send = stubbedSend;
		}
	});
});

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Mock/AWS parity: the AWS runtime is driven through a fake DocumentClient so
 * the commands it builds (item layout, condition expressions, query shape,
 * cursors, batch retries) can be asserted next to the mock's behaviour for the
 * same inputs, without touching the network.
 */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { beforeEach, describe, test } from 'node:test';
import { ApiError, isBlocksError } from '@aws-cdk-blocks/core';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { KVStore as AwsKVStore } from './index.aws.js';
import { KVStore, KVStoreErrors } from './index.mock.js';

beforeEach(() => {
	try {
		rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
		rmSync('.bb-data', { recursive: true, force: true });
	} catch {}
});

/** 2100-01-01 in epoch seconds. Reads hide expired items, so an item that a test reads back needs an expiry that stays in the future. */
const FAR_FUTURE = 4102444800;

let scopeN = 0;
function testScope() {
	return { id: `kv-parity-${++scopeN}-${Date.now()}` } as any;
}

/**
 * An AWS-runtime KVStore wired to a fake doc client. `send` receives each SDK
 * command and returns the simulated DynamoDB response; every command input is
 * recorded so the test can assert its shape. `input(i)` strips `TableName`
 * (the store's fullId, unique per test) so expectations can be literal.
 */
function awsStore(id: string, options?: any, respond: (command: any) => any = () => ({}), scope = testScope()) {
	const store = new AwsKVStore(scope, id, options as never) as any;
	const sent: any[] = [];
	store.docClient = {
		send: async (command: any) => {
			sent.push(command);
			const out = respond(command);
			if (out instanceof Error) throw out;
			return out ?? {};
		},
	};
	const input = (i = 0) => {
		const { TableName: _table, ...rest } = sent[i].input;
		return rest;
	};
	return { store, sent, input, tableName: store.fullId as string };
}

/** A mock store with loosely typed options, for the parity cases driven by plain JavaScript values. */
function mockStore(id: string, options?: any, scope = testScope()): any {
	return new KVStore(scope, id, options as never);
}

/** The one table a batch command addresses, and its requests. */
function batchOf(command: any): { table: string; requests: any } {
	const table = Object.keys(command.input.RequestItems)[0];
	return { table, requests: command.input.RequestItems[table] };
}

async function rejects(promise: Promise<unknown> | (() => unknown), name: string): Promise<Error> {
	try {
		await (typeof promise === 'function' ? promise() : promise);
	} catch (e) {
		assert.ok(isBlocksError(e, name), `expected ${name}, got ${(e as Error).name}: ${(e as Error).message}`);
		return e as Error;
	}
	assert.fail(`expected ${name}`);
}

const ddbError = (name: string, message = name) => {
	const e = new Error(message);
	e.name = name;
	return e;
};

// ── Browser entry ───────────────────────────────────────────────────────────

describe('browser entry exports error constants', () => {
	test('browser entry exports KVStoreErrors matching the mock', async () => {
		const browser = await import('./index.browser.js');
		assert.deepEqual(browser.KVStoreErrors, KVStoreErrors);
	});
});

// ── Item layout ─────────────────────────────────────────────────────────────

describe('AWS put writes the flat item layout', () => {
	test('a string value goes in _bkv_value under _bkv_pk', async () => {
		const { store, input } = awsStore('kv');
		await store.put('a', 'hello');
		assert.deepEqual(input(), { Item: { _bkv_pk: 'a', _bkv_value: 'hello' } });
	});

	test('an object value is one attribute per field, plus _bkv_pk', async () => {
		const { store, input } = awsStore('kv');
		await store.put('a', { name: 'A', n: 1 });
		assert.deepEqual(input().Item, { name: 'A', n: 1, _bkv_pk: 'a' });
	});

	test('a declared key writes the key fields into the item and nothing else of the block', async () => {
		const { store, input } = awsStore('orders', {
			schema: z.object({ userId: z.string(), orderId: z.string(), total: z.number() }),
			key: { partitionKey: 'userId', sortKey: 'orderId' },
		});
		await store.put({ userId: 'alice', orderId: '001' }, { total: 12 });
		assert.deepEqual(input().Item, { userId: 'alice', orderId: '001', total: 12 });
	});

	test('an expiry goes in _bkv_ttl, or in the ttl field when one is named', async () => {
		const { store, input } = awsStore('kv');
		await store.put('a', 'x', { expiresAt: 1800000000 });
		assert.equal(input().Item._bkv_ttl, 1800000000);
		const named = awsStore('sessions', {
			schema: z.object({ id: z.string(), expiresAt: z.number() }),
			key: { partitionKey: 'id' },
			ttl: 'expiresAt',
		});
		await named.store.put({ id: 's' }, { expiresAt: 1800000000 });
		assert.deepEqual(named.input().Item, { id: 's', expiresAt: 1800000000 });
		await named.store.put({ id: 's' }, { expiresAt: 1 }, { expiresAt: 1800000005 });
		assert.deepEqual(named.input(1).Item, { id: 's', expiresAt: 1800000005 });
		// The expiry of the call is in the value before the schema validates it.
		await named.store.put({ id: 's' }, {}, { expiresAt: 1800000009 });
		assert.deepEqual(named.input(2).Item, { id: 's', expiresAt: 1800000009 });
	});

	test('both runtimes reject a reserved field, a field name that DynamoDB cannot store, an empty key field, an empty indexed field, and a disagreeing key', async () => {
		const options = {
			schema: z.object({ pk: z.string(), email: z.string(), note: z.string().optional() }),
			key: { partitionKey: 'pk' },
			indexes: { byEmail: { partitionKey: 'email' } },
		};
		const mock = mockStore('t', options);
		const { store: aws, sent } = awsStore('t', options);
		for (const s of [mock, aws]) {
			await rejects(s.put({ pk: 'a' }, { email: 'e', _bkv_x: 1 }), KVStoreErrors.ValidationFailed);
			for (const json of [
				'{"email":"e","__proto__":{"x":1}}',
				'{"email":"e","extra":[{"deep":{"__proto__":1}}]}',
			]) {
				const e = await rejects(s.put({ pk: 'a' }, JSON.parse(json)), KVStoreErrors.ValidationFailed);
				assert.match(e.message, /a field named '__proto__'/);
			}
			await rejects(s.put({ pk: '' }, { email: 'e' }), KVStoreErrors.ValidationFailed);
			await rejects(s.put({ pk: 'a' }, { email: '' }), KVStoreErrors.ValidationFailed);
			await rejects(s.put({ pk: 'a' }, { pk: 'b', email: 'e' }), KVStoreErrors.ValidationFailed);
			await rejects(s.get('a'), KVStoreErrors.InvalidQuery);
			await rejects(s.get({ pk: 'a', extra: 1 }), KVStoreErrors.InvalidQuery);
		}
		assert.equal(sent.length, 0, 'every rejection happens before a DynamoDB call');
	});
});

// ── Key types ───────────────────────────────────────────────────────────────

describe('a key field has one type in both runtimes', () => {
	test('both runtimes reject a key of the other type with the same message, before any call', async () => {
		const options = {
			schema: z.object({ id: z.number().positive(), label: z.string() }),
			key: { partitionKey: 'id' },
		};
		const aws = awsStore('typed', options);
		const mock = mockStore('typed', options);
		const messages: string[] = [];
		for (const store of [aws.store, mock]) {
			messages.push((await rejects(store.get({ id: '1' }), KVStoreErrors.InvalidQuery)).message);
		}
		assert.equal(messages[0], messages[1]);
		assert.match(messages[0], /'id' must be a number \(received string\)/);
		assert.equal(aws.sent.length, 0);

		await aws.store.put({ id: 1 }, { label: 'l' });
		assert.deepEqual(aws.input().Item, { id: 1, label: 'l' });
	});
});

// ── Reads ───────────────────────────────────────────────────────────────────

describe('AWS get', () => {
	test('is strongly consistent by default and opts out with consistentRead: false', async () => {
		const { store, input } = awsStore('kv');
		await store.get('a');
		assert.deepEqual(input(), { Key: { _bkv_pk: 'a' }, ConsistentRead: true });
		await store.get('a', { consistentRead: false });
		assert.equal(input(1).ConsistentRead, false);
	});

	test('reads the value back out of the flat layout and hides an expired item', async () => {
		let item: any;
		const { store } = awsStore('kv', undefined, () => ({ Item: item }));
		item = { _bkv_pk: 'a', name: 'A', _bkv_ttl: FAR_FUTURE };
		assert.deepEqual(await store.get('a'), { name: 'A' });
		item = { _bkv_pk: 'a', _bkv_value: 'hello' };
		assert.deepEqual(await store.get('a'), 'hello');
		item = { _bkv_pk: 'a', _bkv_value: 'hello', _bkv_ttl: 1 };
		assert.equal(await store.get('a'), null);
		item = undefined;
		assert.equal(await store.get('a'), null);
	});
});

// ── Conditions ──────────────────────────────────────────────────────────────

describe('conditional-write composition (AWS PutCommand shape)', () => {
	test('ifNotExists alone → attribute_not_exists(#pk) on _bkv_pk', async () => {
		const { store, input } = awsStore('kv');
		await store.put('a', 'x', { ifNotExists: true });
		assert.equal(input().ConditionExpression, 'attribute_not_exists(#pk)');
		assert.deepEqual(input().ExpressionAttributeNames, { '#pk': '_bkv_pk' });
		assert.equal(input().ExpressionAttributeValues, undefined);
	});

	test('ifValueEquals alone → #value = :expected on _bkv_value, with the raw value', async () => {
		const { store, input } = awsStore('kv');
		await store.put('a', 2, { ifValueEquals: 1 });
		assert.equal(input().ConditionExpression, '#value = :expected');
		assert.deepEqual(input().ExpressionAttributeNames, { '#value': '_bkv_value' });
		assert.deepEqual(input().ExpressionAttributeValues, { ':expected': 1 });
	});

	test('ifNotExists + ifValueEquals → OR', async () => {
		const { store, input } = awsStore('kv');
		await store.put('a', 'x', { ifNotExists: true, ifValueEquals: 'old' });
		assert.equal(input().ConditionExpression, 'attribute_not_exists(#pk) OR #value = :expected');
	});

	test('ifFieldEquals → one clause per field, AND inside, and OR with ifNotExists', async () => {
		const { store, input } = awsStore('kv');
		await store.put('a', { v: 2, name: 'B' }, { ifFieldEquals: { v: 1 } });
		assert.equal(input().ConditionExpression, '#field0 = :val0');
		assert.deepEqual(input().ExpressionAttributeNames, { '#field0': 'v' });
		assert.deepEqual(input().ExpressionAttributeValues, { ':val0': 1 });
		await store.put('a', { v: 3, name: 'C' }, { ifNotExists: true, ifFieldEquals: { v: 2, name: 'B' } });
		assert.equal(
			input(1).ConditionExpression,
			'attribute_not_exists(#pk) OR (#field0 = :val0 AND #field1 = :val1)',
		);
	});

	test('a declared key names its partition field in attribute_not_exists', async () => {
		const { store, input } = awsStore('jobs', {
			schema: z.object({ jobId: z.string(), state: z.string() }),
			key: { partitionKey: 'jobId' },
		});
		await store.put({ jobId: 'j' }, { state: 'q' }, { ifNotExists: true });
		assert.deepEqual(input().ExpressionAttributeNames, { '#pk': 'jobId' });
	});

	test('no conditions → no ConditionExpression; ifValueEquals: undefined is a no-op; null is a real condition', async () => {
		const { store, input } = awsStore('kv');
		await store.put('a', 'x');
		assert.equal(input().ConditionExpression, undefined);
		await store.put('a', 'x', { ifValueEquals: undefined });
		assert.equal(input(1).ConditionExpression, undefined);
		await store.put('a', 'x', { ifValueEquals: null });
		assert.deepEqual(input(2).ExpressionAttributeValues, { ':expected': null });
	});

	test('a null option is absent on AWS too: no expiry attribute, no condition, a consistent read', async () => {
		const { store, sent, input } = awsStore('kv');
		await store.put('a', 'x', { ttlSeconds: null, expiresAt: null, ifNotExists: null });
		assert.deepEqual(input(), { Item: { _bkv_pk: 'a', _bkv_value: 'x' } });
		await store.get('a', { consistentRead: null });
		assert.equal(input(1).ConsistentRead, true);
		await store.delete('a', { ifExists: null });
		assert.equal(input(2).ConditionExpression, undefined);
		await store.putBatch([{ key: 'b', value: 'y', ttlSeconds: null, expiresAt: null }]);
		assert.deepEqual(batchOf(sent[3]).requests, [{ PutRequest: { Item: { _bkv_pk: 'b', _bkv_value: 'y' } } }]);
		// `ifFieldEquals: null` stays a call error, before any call.
		await rejects(store.put('a', { n: 1 }, { ifFieldEquals: null }), KVStoreErrors.InvalidQuery);
		assert.equal(sent.length, 4);
	});

	test('both runtimes reject ifValueEquals with an object, an empty ifFieldEquals, and both checks together', async () => {
		const mock = mockStore('kv');
		const { store: aws, sent } = awsStore('kv');
		for (const s of [mock, aws]) {
			await rejects(s.put('k', { a: 2 }, { ifValueEquals: { a: 1 } }), KVStoreErrors.InvalidQuery);
			await rejects(s.put('k', { a: 2 }, { ifFieldEquals: {} }), KVStoreErrors.InvalidQuery);
			await rejects(s.put('k', { a: 2 }, { ifFieldEquals: { a: undefined } }), KVStoreErrors.InvalidQuery);
			await rejects(
				s.put('k', { a: 2 }, { ifFieldEquals: { a: 1 }, ifValueEquals: 1 }),
				KVStoreErrors.InvalidQuery,
			);
			await rejects(s.delete('k', { ifFieldEquals: {} }), KVStoreErrors.InvalidQuery);
		}
		assert.equal(sent.length, 0);
	});

	test('a rejected conditional write maps to a 409 ApiError with the same retriable flag as the mock', async () => {
		const { store } = awsStore('kv', undefined, () => ddbError('ConditionalCheckFailedException'));
		const mock = new KVStore(testScope(), 'kv');
		await mock.put('a', 'x');
		const cases: [any, boolean][] = [
			[{ ifNotExists: true }, false],
			[{ ifValueEquals: 'stale' }, true],
			[{ ifNotExists: true, ifValueEquals: 'stale' }, true],
		];
		for (const [options, retriable] of cases) {
			for (const s of [store, mock]) {
				try {
					await s.put('a', 'y', options);
					assert.fail('expected a conflict');
				} catch (e) {
					assert.ok(e instanceof ApiError);
					assert.equal(e.status, 409);
					assert.equal(e.name, KVStoreErrors.ConditionalCheckFailed);
					assert.equal(e.retriable, retriable, `${JSON.stringify(options)} retriable`);
				}
			}
		}
	});
});

describe('conditional-delete composition (AWS DeleteCommand shape)', () => {
	test('ifExists + ifValueEquals compose with AND; a conflict carries the retriable flag the mock derives', async () => {
		const { store, input } = awsStore('kv', undefined, (c) =>
			c.input.ConditionExpression ? ddbError('ConditionalCheckFailedException') : {},
		);
		await store.delete('a');
		assert.equal(input().ConditionExpression, undefined);
		assert.deepEqual(input().Key, { _bkv_pk: 'a' });
		const cases: [any, boolean][] = [
			[{ ifExists: true }, false],
			[{ ifValueEquals: 'stale' }, true],
			[{ ifExists: true, ifValueEquals: 'stale' }, false],
		];
		for (const [options, retriable] of cases) {
			const e = (await rejects(store.delete('a', options), KVStoreErrors.ConditionalCheckFailed)) as ApiError;
			assert.equal(e.status, 409);
			assert.equal(e.retriable, retriable, `aws ${JSON.stringify(options)}`);
		}
	});

	test('the delete expressions', async () => {
		const { store, sent } = awsStore('kv');
		await store.delete('a', { ifExists: true });
		await store.delete('a', { ifValueEquals: 'v' });
		await store.delete('a', { ifExists: true, ifValueEquals: 'v' });
		assert.deepEqual(
			sent.map((c) => c.input.ConditionExpression),
			['attribute_exists(#pk)', '#value = :expected', 'attribute_exists(#pk) AND #value = :expected'],
		);
	});
});

// ── Query and scan ──────────────────────────────────────────────────────────

describe('AWS query', () => {
	const options = {
		schema: z.object({ pk: z.string(), sk: z.number(), n: z.string() }),
		key: { partitionKey: 'pk', sortKey: 'sk' },
		indexes: { byN: { partitionKey: 'n', sortKey: 'sk' } },
	};

	test('builds the KeyConditionExpression, index, order and limit', async () => {
		const { store, input } = awsStore('t', options, () => ({ Items: [] }));
		await Array.fromAsync(
			store.query({
				index: 'byN',
				where: { n: { equals: 'x' }, sk: { between: [1, 5] } },
				order: 'desc',
				limit: 10,
			}),
		);
		assert.deepEqual(input(), {
			IndexName: 'byN',
			KeyConditionExpression: '#pk = :pkval AND #sk BETWEEN :skval1 AND :skval2',
			ExpressionAttributeNames: { '#pk': 'n', '#sk': 'sk' },
			ExpressionAttributeValues: { ':pkval': 'x', ':skval1': 1, ':skval2': 5 },
			ExclusiveStartKey: undefined,
			Limit: 10,
			ScanIndexForward: false,
		});
	});

	test('an empty sort condition issues a partition-only expression with no #sk', async () => {
		const { store, input } = awsStore('t', options, () => ({ Items: [] }));
		await Array.fromAsync(store.query({ where: { pk: { equals: 'p' }, sk: {} } }));
		assert.equal(input().KeyConditionExpression, '#pk = :pkval');
		assert.deepEqual(input().ExpressionAttributeNames, { '#pk': 'pk' });
	});

	test('two sort conditions, a bad where and an unknown index are rejected before any call', async () => {
		const { store: s, sent } = awsStore('t', options);
		await rejects(
			() => s.query({ where: { pk: { equals: 'p' }, sk: { greaterThan: 1, lessThan: 2 } } }),
			KVStoreErrors.InvalidQuery,
		);
		await rejects(() => s.query({ where: { pk: 'p' } }), KVStoreErrors.InvalidQuery);
		await rejects(() => s.query({ index: 'nope', where: { pk: { equals: 'p' } } }), KVStoreErrors.InvalidQuery);
		assert.equal(sent.length, 0);
	});

	test('follows LastEvaluatedKey, hides expired items, and yields the entry shape', async () => {
		const pages = [
			{
				Items: [
					{ pk: 'p', sk: 1, n: 'a', _bkv_ttl: 1 },
					{ pk: 'p', sk: 2, n: 'b' },
				],
				LastEvaluatedKey: { pk: 'p', sk: 2 },
			},
			{ Items: [{ pk: 'p', sk: 3, n: 'c', _bkv_ttl: FAR_FUTURE }] },
		];
		const { store, sent } = awsStore('t', options, () => pages.shift());
		const results = store.query({ where: { pk: { equals: 'p' } } });
		assert.deepEqual(await Array.fromAsync(results), [
			{ key: { pk: 'p', sk: 2 }, value: { pk: 'p', sk: 2, n: 'b' } },
			{ key: { pk: 'p', sk: 3 }, value: { pk: 'p', sk: 3, n: 'c' }, expiresAt: FAR_FUTURE },
		]);
		assert.equal(sent[1].input.ExclusiveStartKey.sk, 2);
		assert.equal(results.cursor, undefined);
	});

	test('stops at limit with a cursor for the last entry, and a cursor becomes ExclusiveStartKey', async () => {
		// Every page says more may follow; the loop must stop at `limit`, not at the end of the data.
		const { store, input } = awsStore('t', options, (c) =>
			c.input.ExclusiveStartKey
				? { Items: [] }
				: {
						Items: [
							{ pk: 'p', sk: 1, n: 'a' },
							{ pk: 'p', sk: 2, n: 'b' },
							{ pk: 'p', sk: 3, n: 'c' },
						],
						LastEvaluatedKey: { pk: 'p', sk: 3 },
					},
		);
		const first = store.query({ where: { pk: { equals: 'p' } }, limit: 2 });
		assert.equal((await Array.fromAsync(first)).length, 2);
		assert.equal(input().Limit, 2);
		assert.deepEqual(JSON.parse(Buffer.from(first.cursor, 'base64url').toString()), {
			v: 1,
			store: store.model.cursorTag,
			index: null,
			key: { pk: 'p', sk: 2 },
		});
		assert.match(store.model.cursorTag, /^[A-Za-z0-9_-]{16}$/);
		await Array.fromAsync(store.query({ where: { pk: { equals: 'p' } }, cursor: first.cursor }));
		assert.deepEqual(input(1).ExclusiveStartKey, { pk: 'p', sk: 2 });
		// An index cursor carries the index key and the table key.
		const indexed = store.query({ index: 'byN', where: { n: { equals: 'a' } }, limit: 1 });
		await Array.fromAsync(indexed);
		assert.deepEqual(JSON.parse(Buffer.from(indexed.cursor, 'base64url').toString()).key, {
			pk: 'p',
			sk: 1,
			n: 'a',
		});
	});

	test('the mock and AWS produce the same cursor for the same item', async () => {
		// One scope for both, as in an app: the same store has the same fullId, and so the same cursor tag.
		const scope = testScope();
		const mock = mockStore('t', options, scope);
		await mock.put({ pk: 'p', sk: 1 }, { n: 'a' });
		const m = mock.query({ where: { pk: { equals: 'p' } }, limit: 1 });
		await Array.fromAsync(m);
		const { store } = awsStore(
			't',
			options,
			() => ({
				Items: [{ pk: 'p', sk: 1, n: 'a' }],
				LastEvaluatedKey: { pk: 'p', sk: 1 },
			}),
			scope,
		);
		const a = store.query({ where: { pk: { equals: 'p' } }, limit: 1 });
		await Array.fromAsync(a);
		assert.equal(a.cursor, m.cursor);
		// A cursor of the mock reads on in the AWS runtime of the same store.
		await Array.fromAsync(store.query({ where: { pk: { equals: 'p' } }, limit: 1, cursor: m.cursor }));
	});

	test('both runtimes reject a partition value, a sort operand and a cursor key value that fail the key check, with the same error', async () => {
		const mock = mockStore('t', options);
		const { store: aws, sent } = awsStore('t', options);
		const badCursor = Buffer.from(JSON.stringify({ v: 1, index: null, key: { pk: 'p', sk: '1' } })).toString(
			'base64url',
		);
		const pk = { equals: 'p' };
		const calls: Array<[object, string]> = [
			[{ where: { pk: { equals: 1 } } }, KVStoreErrors.InvalidQuery],
			[{ where: { pk: { equals: '' } } }, KVStoreErrors.ValidationFailed],
			[{ where: { pk, sk: { greaterThan: '1' } } }, KVStoreErrors.InvalidQuery],
			[{ where: { pk, sk: { between: [1] } } }, KVStoreErrors.InvalidQuery],
			[{ where: { pk, sk: { beginsWith: '1' } } }, KVStoreErrors.InvalidQuery],
			[{ where: { pk, sk: { like: 1 } } }, KVStoreErrors.InvalidQuery],
			[{ where: { pk, sk: 1 } }, KVStoreErrors.InvalidQuery],
			[{ index: 'byN', where: { n: { equals: 5 } } }, KVStoreErrors.InvalidQuery],
			[{ where: { pk }, cursor: badCursor }, KVStoreErrors.InvalidQuery],
		];
		for (const [call, name] of calls) {
			const fromMock = await rejects(() => mock.query(call), name);
			const fromAws = await rejects(() => aws.query(call), name);
			assert.equal(fromAws.message, fromMock.message);
		}
		assert.equal(sent.length, 0, 'every rejection happens before a DynamoDB call');
	});

	test('both runtimes reject a cursor of another partition or index with the same name', async () => {
		const mock = mockStore('t', options);
		const { store: aws } = awsStore('t', options);
		const foreign = Buffer.from(JSON.stringify({ v: 1, index: null, key: { pk: 'other', sk: 1 } })).toString(
			'base64url',
		);
		for (const s of [mock, aws]) {
			await rejects(
				() => s.query({ where: { pk: { equals: 'p' } }, cursor: foreign }),
				KVStoreErrors.InvalidQuery,
			);
			await rejects(
				() => s.query({ index: 'byN', where: { n: { equals: 'x' } }, cursor: foreign }),
				KVStoreErrors.InvalidQuery,
			);
			await rejects(() => s.scan({ cursor: 'garbage' }), KVStoreErrors.InvalidQuery);
		}
	});

	test('both runtimes reject a cursor of another store with the same key shape, and accept an untagged cursor', async () => {
		// Two stores with the same key shape: before cursors named their store,
		// a cursor of one read on in the other.
		const other = mockStore('t-other', options);
		await other.put({ pk: 'p', sk: 1 }, { n: 'a' });
		await other.put({ pk: 'p', sk: 2 }, { n: 'b' });
		const page = other.query({ where: { pk: { equals: 'p' } }, limit: 1 });
		await Array.fromAsync(page);
		const scanPage = other.scan({ limit: 1 });
		await Array.fromAsync(scanPage);
		assert.ok(page.cursor && scanPage.cursor);

		const mock = mockStore('t', options);
		const { store: aws, sent } = awsStore('t', options);
		const fromMock = await rejects(
			() => mock.query({ where: { pk: { equals: 'p' } }, cursor: page.cursor }),
			KVStoreErrors.InvalidQuery,
		);
		const fromAws = await rejects(
			() => aws.query({ where: { pk: { equals: 'p' } }, cursor: page.cursor }),
			KVStoreErrors.InvalidQuery,
		);
		assert.equal(fromAws.message, fromMock.message);
		await rejects(() => mock.scan({ cursor: scanPage.cursor }), KVStoreErrors.InvalidQuery);
		await rejects(() => aws.scan({ cursor: scanPage.cursor }), KVStoreErrors.InvalidQuery);
		assert.equal(sent.length, 0, 'a foreign cursor is rejected before a DynamoDB call');

		// A cursor of 1.0.0 has no store tag and still reads on, on both runtimes.
		const untagged = Buffer.from(JSON.stringify({ v: 1, index: null, key: { pk: 'p', sk: 1 } })).toString(
			'base64url',
		);
		await mock.put({ pk: 'p', sk: 1 }, { n: 'a' });
		await mock.put({ pk: 'p', sk: 2 }, { n: 'b' });
		const rest = await Array.fromAsync(mock.query({ where: { pk: { equals: 'p' } }, cursor: untagged }));
		assert.deepEqual(
			rest.map((e: any) => e.key),
			[{ pk: 'p', sk: 2 }],
		);
		await Array.fromAsync(aws.query({ where: { pk: { equals: 'p' } }, cursor: untagged }));
		assert.deepEqual(sent.at(-1).input.ExclusiveStartKey, { pk: 'p', sk: 1 });
	});
});

describe('AWS scan', () => {
	test('a null cursor and limit send no ExclusiveStartKey and no Limit; a bad limit is rejected before any call', async () => {
		const { store, sent, input } = awsStore('kv', undefined, () => ({ Items: [] }));
		await Array.fromAsync(store.scan({ limit: null, cursor: null }));
		assert.equal(input().Limit, undefined);
		assert.equal(input().ExclusiveStartKey, undefined);
		await rejects(() => store.scan({ limit: 0 }), KVStoreErrors.InvalidQuery);
		await rejects(() => store.query({ index: 'nope', where: {}, limit: 0 }), KVStoreErrors.InvalidQuery);
		assert.equal(sent.length, 1);
	});

	test('passes Limit, follows LastEvaluatedKey, filters expired unless includeExpired', async () => {
		const page = {
			Items: [
				{ _bkv_pk: 'a', _bkv_value: 1, _bkv_ttl: 1 },
				{ _bkv_pk: 'b', _bkv_value: 2 },
			],
		};
		const { store, input } = awsStore('kv', undefined, () => page);
		assert.deepEqual(await Array.fromAsync(store.scan({ limit: 5 })), [{ key: 'b', value: 2 }]);
		assert.equal(input().Limit, 5);
		assert.deepEqual(
			(await Array.fromAsync(store.scan({ includeExpired: true }))).map((e: any) => e.key),
			['a', 'b'],
		);
	});
});

// ── Batches ─────────────────────────────────────────────────────────────────

describe('AWS batch calls retry unprocessed entries', () => {
	const options = { schema: z.object({ id: z.string(), value: z.number() }), key: { partitionKey: 'id' } };

	test('getBatch resubmits only the unprocessed keys, merges results, and hides expired items', async () => {
		let attempt = 0;
		const { store, sent } = awsStore('t', options, (c) => {
			attempt++;
			const { table, requests } = batchOf(c);
			if (attempt === 1) {
				return {
					Responses: { [table]: [{ id: 'a', value: 1 }] },
					UnprocessedKeys: { [table]: { Keys: requests.Keys.slice(1) } },
				};
			}
			return {
				Responses: {
					[table]: [
						{ id: 'b', value: 2 },
						{ id: 'c', value: 3, _bkv_ttl: 1 },
					],
				},
			};
		});
		store.backoff = async () => {};
		const got = await store.getBatch([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]);
		assert.deepEqual(got, [{ id: 'a', value: 1 }, { id: 'b', value: 2 }, null, null]);
		assert.equal(sent.length, 2);
		assert.deepEqual(batchOf(sent[1]).requests.Keys, [{ id: 'b' }, { id: 'c' }, { id: 'd' }]);
	});

	test('getBatch throws BatchIncomplete when keys never resolve', async () => {
		const { store } = awsStore('t', options, (c) => {
			const { table, requests } = batchOf(c);
			return { UnprocessedKeys: { [table]: { Keys: requests.Keys } } };
		});
		store.backoff = async () => {};
		await rejects(store.getBatch([{ id: 'a' }]), KVStoreErrors.BatchIncomplete);
	});

	test('putBatch writes flat items and resubmits only the unprocessed requests', async () => {
		let attempt = 0;
		const { store, sent } = awsStore('t', options, (c) => {
			attempt++;
			const { table, requests } = batchOf(c);
			return attempt === 1 ? { UnprocessedItems: { [table]: requests.slice(1) } } : {};
		});
		store.backoff = async () => {};
		await store.putBatch([
			{ key: { id: 'a' }, value: { value: 1 } },
			{ key: { id: 'b' }, value: { value: 2 }, expiresAt: 1800000000 },
		]);
		assert.deepEqual(batchOf(sent[0]).requests, [
			{ PutRequest: { Item: { id: 'a', value: 1 } } },
			{ PutRequest: { Item: { id: 'b', value: 2, _bkv_ttl: 1800000000 } } },
		]);
		assert.deepEqual(batchOf(sent[1]).requests, [
			{ PutRequest: { Item: { id: 'b', value: 2, _bkv_ttl: 1800000000 } } },
		]);
	});

	test('deleteBatch resubmits only the unprocessed deletes and throws when they never complete', async () => {
		let attempt = 0;
		const { store, sent } = awsStore('t', options, (c) => {
			attempt++;
			const { table, requests } = batchOf(c);
			return attempt === 1 ? { UnprocessedItems: { [table]: requests.slice(1) } } : {};
		});
		store.backoff = async () => {};
		await store.deleteBatch([{ id: 'a' }, { id: 'b' }]);
		assert.deepEqual(batchOf(sent[1]).requests, [{ DeleteRequest: { Key: { id: 'b' } } }]);
		const stuck = awsStore('t', options, (c) => {
			const { table, requests } = batchOf(c);
			return { UnprocessedItems: { [table]: requests } };
		});
		stuck.store.backoff = async () => {};
		await rejects(stuck.store.deleteBatch([{ id: 'a' }]), KVStoreErrors.BatchIncomplete);
	});
});

describe('AWS batch calls send their requests in parallel', () => {
	const options = { schema: z.object({ id: z.string(), value: z.number() }), key: { partitionKey: 'id' } };
	const keys = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `k${i}` }));
	const entries = (n: number) => keys(n).map((key, value) => ({ key, value: { value } }));

	/**
	 * A store whose requests wait for each other: all requests in flight are
	 * answered together, as one round trip. `respond` gets each command and its
	 * position in the order the requests were sent.
	 */
	function roundTripStore(respond: (command: any, index: number) => any = () => ({})) {
		const trips: number[] = [];
		let waiting: (() => void)[] = [];
		const aws = awsStore('t', options, (command) => {
			const index = aws.sent.length - 1;
			if (waiting.length === 0) {
				setImmediate(() => {
					const answered = waiting;
					waiting = [];
					trips.push(answered.length);
					// Last sent, first answered.
					for (const answer of answered.reverse()) answer();
				});
			}
			return new Promise((resolve, reject) => {
				waiting.push(() => {
					const out = respond(command, index);
					if (out instanceof Error) reject(out);
					else resolve(out);
				});
			});
		});
		aws.store.backoff = async () => {};
		return { ...aws, trips };
	}

	/** An error as the SDK throws it for a request that it sent. No status means that the connection was lost. */
	const sentError = (name: string, httpStatusCode?: number) =>
		Object.assign(ddbError(name), { $metadata: { httpStatusCode } });

	/** A store on the real SDK client, down to its request handler. `handle` throws, or returns a status and a body. */
	function sdkStore(
		handle: () => Promise<{ status: number; body: object; headers?: Record<string, string> }>,
		maxAttempts?: number,
	) {
		const client = new DynamoDBClient({
			region: 'us-east-1',
			credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
			maxAttempts,
		});
		client.config.requestHandler = {
			handle: async () => {
				const { status, body, headers } = await handle();
				return {
					response: {
						statusCode: status,
						headers: { 'content-type': 'application/x-amz-json-1.0', ...headers },
						body: new TextEncoder().encode(JSON.stringify(body)),
					},
				};
			},
		} as never;
		const { store } = awsStore('t', options);
		store.docClient = DynamoDBDocumentClient.from(client);
		store.backoff = async () => {};
		return store;
	}

	const sum = (trips: number[]) => trips.reduce((a, b) => a + b, 0);

	test('at most 16 requests are in flight, so 16 requests take one round trip', async () => {
		const calls: [string, number, (store: any, n: number) => Promise<unknown>][] = [
			['getBatch', 100, (store, n) => store.getBatch(keys(n))],
			['putBatch', 25, (store, n) => store.putBatch(entries(n))],
			['deleteBatch', 25, (store, n) => store.deleteBatch(keys(n))],
		];
		for (const [name, perRequest, call] of calls) {
			for (const requests of [0, 1, 16, 40, 200]) {
				const { store, trips } = roundTripStore();
				await call(store, requests * perRequest);
				assert.equal(sum(trips), requests, `${name}: requests`);
				assert.equal(trips.length, Math.ceil(requests / 16), `${name}: round trips for ${requests} requests`);
				assert.ok(Math.max(0, ...trips) <= 16, `${name}: in flight`);
			}
		}
	});

	test('parallel batch calls on one store share 15 requests in flight beside one of each call', async () => {
		const { store, trips } = roundTripStore();
		await Promise.all(Array.from({ length: 4 }, () => store.getBatch(keys(20 * 100))));
		assert.equal(sum(trips), 80);
		assert.equal(Math.max(...trips), 19);

		trips.length = 0;
		await Promise.all(Array.from({ length: 40 }, () => store.putBatch(entries(25))));
		assert.deepEqual(trips, [40], 'a call of one request does not wait for the other calls');
	});

	test('a batch call that starts beside a larger one gets shared requests before that one ends', async () => {
		const { store, sent, trips } = roundTripStore();
		const large = store.putBatch(entries(200 * 25));
		while (sent.length < 16) await new Promise((resolve) => setImmediate(resolve));
		const before = trips.length;
		await store.putBatch(entries(10 * 25));
		assert.ok(trips.length - before < 6, `${trips.length - before} round trips for 10 requests`);
		await large;
		assert.equal(sum(trips), 210);
	});

	test('getBatch returns the order of the keys when a later request is answered first', async () => {
		const { store } = roundTripStore((c) => {
			const { table, requests } = batchOf(c);
			return { Responses: { [table]: requests.Keys.map(({ id }: any) => ({ id, value: Number(id.slice(1)) })) } };
		});
		const got = await store.getBatch(keys(250));
		assert.deepEqual(
			got.map((v: any) => v.value),
			keys(250).map((_, i) => i),
		);
	});

	test('the later write of a repeated key wins, also when its request is answered first', async () => {
		const table = new Map<string, number>();
		const { store, trips } = roundTripStore((c) => {
			for (const { PutRequest } of batchOf(c).requests) table.set(PutRequest.Item.id, PutRequest.Item.value);
			return {};
		});
		const writes = entries(100);
		writes[60] = { key: { id: 'k0' }, value: { value: 60 } };
		writes[99] = { key: { id: 'k60' }, value: { value: 99 } };
		await store.putBatch(writes);
		assert.equal(table.get('k0'), 60);
		assert.equal(table.get('k60'), 99);
		assert.deepEqual(trips, [2, 2], 'the request that repeats a key waits, and the one after it does not');
	});

	test('a throttled batch retries one request at a time, then goes on with two requests in flight', async () => {
		const written = new Set<string>();
		const { store, trips } = roundTripStore((c, index) => {
			const { table, requests } = batchOf(c);
			// The first 16 requests are throttled: one as a whole, the others in part.
			if (index === 3) return sentError('ProvisionedThroughputExceededException', 400);
			const left = index < 16 ? requests.slice(10) : [];
			for (const { PutRequest } of requests.slice(0, requests.length - left.length))
				written.add(PutRequest.Item.id);
			return { UnprocessedItems: { [table]: left } };
		});
		const waits: number[] = [];
		store.backoff = async (attempt: number) => void waits.push(attempt);
		await store.putBatch(entries(32 * 25));
		assert.deepEqual(trips, [16, ...Array(16).fill(1), ...Array(8).fill(2)]);
		assert.equal(written.size, 32 * 25);
		assert.deepEqual(waits, [1], 'a retry does not wait when the retry before it completed at once');
	});

	test('a batch throttled twice goes on with one request in flight', async () => {
		const { store, trips } = roundTripStore((c, index) => {
			const { table, requests } = batchOf(c);
			return {
				UnprocessedItems: { [table]: index < 16 || index === 32 || index === 33 ? requests.slice(10) : [] },
			};
		});
		await store.putBatch(entries(22 * 25));
		assert.deepEqual(trips, [16, ...Array(16).fill(1), 2, 1, 1, 1, 1, 1, 1]);
	});

	test('a batch that slowed down doubles its requests in flight after 32 complete requests', async () => {
		const { store, trips } = roundTripStore((c, index) => {
			const { table, requests } = batchOf(c);
			return { UnprocessedItems: { [table]: index === 15 ? requests.slice(10) : [] } };
		});
		await store.putBatch(entries(200 * 25));
		const widths = trips.filter((n, i) => n !== trips[i - 1]);
		assert.deepEqual(widths.slice(0, 6), [16, 1, 2, 4, 8, 16]);
		assert.equal(trips.filter((n) => n === 2).length, 16);
		assert.equal(sum(trips), 201);
	});

	test('a retry waits again after a request that needed more than one', async () => {
		const attempts = new Map<string, number>();
		const { store } = roundTripStore((c) => {
			const { table, requests } = batchOf(c);
			const { id } = requests[0].DeleteRequest.Key;
			const attempt = (attempts.get(id) ?? 0) + 1;
			attempts.set(id, attempt);
			// The last request is retried first, and needs two retries.
			return { UnprocessedItems: { [table]: attempt < (id === 'k75' ? 3 : 2) ? requests : [] } };
		});
		const waits: number[] = [];
		store.backoff = async (attempt: number) => void waits.push(attempt);
		await store.deleteBatch(keys(4 * 25));
		assert.deepEqual(waits, [1, 2, 1]);
	});

	/** A store whose requests stay in flight until the test answers them, by position in the order they were sent. */
	function heldStore() {
		const held: { command: any; resolve: (out: object) => void; reject: (err: unknown) => void }[] = [];
		const { store } = awsStore('t', options, (command) => {
			return new Promise((resolve, reject) => held.push({ command, resolve, reject }));
		});
		store.backoff = async () => {};
		const settle = () => new Promise((resolve) => setImmediate(resolve));
		return {
			store,
			held,
			complete: (i: number) => {
				held[i].resolve({});
				return settle();
			},
			throttle: (i: number) => {
				const { table, requests } = batchOf(held[i].command);
				held[i].resolve({ UnprocessedItems: { [table]: requests } });
				return settle();
			},
			fail: (i: number, err: unknown) => {
				held[i].reject(err);
				return settle();
			},
			settle,
		};
	}

	test('while throttled requests are in flight, one new request at a time follows each complete one', async () => {
		const { store, held, complete, throttle, settle } = heldStore();
		const call = store.putBatch(entries(24 * 25));
		await settle();
		assert.equal(held.length, 16);
		await throttle(1);
		assert.equal(held.length, 16, 'nothing starts after a throttled request');
		await complete(2);
		assert.equal(held.length, 17);
		await complete(3);
		assert.equal(held.length, 17, 'one at a time');
		await complete(16);
		assert.equal(held.length, 18);
		await throttle(17);
		assert.equal(held.length, 18, 'a throttled request stops it');
		for (let i = 4; i < 16; i++) await complete(i);
		assert.equal(held.length, 19);
		await complete(0);
		await complete(18);
		assert.equal(
			held.length,
			20,
			'the last answer ends the phase, and the first of the two leftovers is sent again',
		);
		assert.deepEqual(batchOf(held[19].command).requests, batchOf(held[1].command).requests);
		for (let i = 19; i < held.length; i++) await complete(i);
		await call;
		assert.equal(held.length, 26);
	});

	test('no new request starts after an error that no retry can fix', async () => {
		for (const throttled of [false, true]) {
			const { store, held, complete, throttle, fail, settle } = heldStore();
			let settled = false;
			const call = assert
				.rejects(store.putBatch(entries(40 * 25)), { name: 'AccessDeniedException' })
				.finally(() => {
					settled = true;
				});
			await settle();
			if (throttled) await throttle(0);
			else await complete(0);
			await complete(1);
			const started = held.length;
			await fail(started - 1, sentError('AccessDeniedException', 400));
			assert.equal(settled, false, 'the call waits for the requests in flight');
			for (let i = 2; i < started - 1; i++) await complete(i);
			await call;
			await settle();
			assert.equal(held.length, started);
		}
	});

	test('when several requests fail, the error is that of the earliest one, in any order of the answers', async () => {
		for (const order of [
			[2, 5],
			[5, 2],
		]) {
			const { store, held, complete, fail, settle } = heldStore();
			const call = assert.rejects(store.putBatch(entries(16 * 25)), { name: 'Error2' });
			await settle();
			for (const i of order) await fail(i, sentError(`Error${i}`, 400));
			for (let i = 0; i < held.length; i++) if (!order.includes(i)) await complete(i);
			await call;
		}
	});

	test('no new request starts after the call gave up', async () => {
		const { store, held, throttle, settle } = heldStore();
		const call = rejects(store.putBatch(entries(40 * 25)), KVStoreErrors.BatchIncomplete);
		await settle();
		for (let i = 0; i < 20; i++) await throttle(i);
		await call;
		await settle();
		assert.equal(held.length, 20, '16 requests, and 4 retries of one of them');
	});

	test('a throttling error of a single request reaches the caller', async () => {
		const { store, sent } = roundTripStore(() => sentError('ProvisionedThroughputExceededException', 400));
		await assert.rejects(store.putBatch(entries(25)), { name: 'ProvisionedThroughputExceededException' });
		assert.equal(sent.length, 1);
	});

	test('a request that fails beside others is sent again on its own, and its second failure ends the call', async () => {
		let answered = 0;
		const { store, sent, trips } = roundTripStore((_c, index) => {
			answered++;
			// The first failure is the one sent again. The other failures must not be unhandled rejections.
			if (index >= 15) return sentError('TimeoutError');
			return index % 2 === 0 ? {} : sentError('InternalServerError', 500);
		});
		await assert.rejects(store.putBatch(entries(1000)), { name: 'TimeoutError' });
		assert.deepEqual(trips, [16, 1, 1], '16 requests, a new one beside them, and the one sent again');
		assert.equal(answered, sent.length, 'the call waits for every request in flight');
	});

	test('a batch succeeds when requests fail only while others are in flight', async () => {
		const { store, trips } = roundTripStore((_c, index) =>
			index < 16 && index % 2 === 1 ? sentError('TimeoutError') : {},
		);
		await store.putBatch(entries(32 * 25));
		// One new request beside the failed ones, 8 requests again, and the last 15 two at a time.
		assert.deepEqual(trips, [16, 1, ...Array(8).fill(1), ...Array(7).fill(2), 1]);
	});

	test('a batch gives up when one request stays unprocessed, and the error counts all entries not confirmed', async () => {
		const attempts = new Map<string, number>();
		const { store, trips } = roundTripStore((c) => {
			const { table, requests } = batchOf(c);
			const { id } = requests[0].DeleteRequest.Key;
			attempts.set(id, (attempts.get(id) ?? 0) + 1);
			// k375 is in the last request sent, which is answered, and so retried, first.
			return { UnprocessedItems: { [table]: id === 'k375' ? requests.slice(0, 7) : requests } };
		});
		const e = await rejects(store.deleteBatch(keys(20 * 25)), KVStoreErrors.BatchIncomplete);
		assert.equal(attempts.get('k375'), 5);
		assert.deepEqual(trips, [16, 1, 1, 1, 1]);
		// 7 of k375's request, 15 requests not retried, and 4 requests not sent.
		assert.match(e.message, /deleteBatch did not complete: DynamoDB has not confirmed 482 entries\./);
	});

	test('the count includes a write that completed before its connection was lost, and sending the batch again repairs it', async () => {
		const table = new Map<string, number>();
		let throttled = true;
		const { store, trips } = roundTripStore((c, index) => {
			const { table: name, requests } = batchOf(c);
			// The second request writes 10 entries, and then nothing more until the throttling ends.
			const done = !throttled || index === 0 ? requests.length : index === 1 ? 10 : 0;
			for (const { PutRequest } of requests.slice(0, done)) table.set(PutRequest.Item.id, PutRequest.Item.value);
			// The first request is written, but its answer is lost.
			if (index === 0) return sentError('TimeoutError');
			return { UnprocessedItems: { [name]: requests.slice(done) } };
		});
		const batch = entries(50);
		const e = await rejects(store.putBatch(batch), KVStoreErrors.BatchIncomplete);
		assert.deepEqual(trips, [2, 1, 1, 1, 1]);
		assert.match(e.message, /DynamoDB has not confirmed 40 entries\./, '25 of the lost request, and 15 throttled');
		assert.deepEqual(
			[...table.keys()].sort(),
			keys(35)
				.map(({ id }) => id)
				.sort(),
			'only 15 entries are missing',
		);

		throttled = false;
		await store.putBatch(batch);
		assert.deepEqual(table, new Map(batch.map(({ key, value }) => [key.id, value.value])));
	});

	// The SDK corrects its clock from the date of an answer, and then retries the request.
	const otherClock = { date: new Date(Date.now() + 600_000).toUTCString() };
	const answer = (status: number, type?: string, headers?: Record<string, string>) => ({
		status,
		headers,
		body: type ? { __type: `com.amazonaws.dynamodb.v20120810#${type}`, message: type } : {},
	});
	const failures: [what: string, again: boolean, failure: ReturnType<typeof answer> | Error][] = [
		['a throttling error', true, answer(400, 'ProvisionedThroughputExceededException')],
		['a 429 without a known name', true, answer(429)],
		['an error that the service model marks as retryable', true, answer(400, 'ReplicatedWriteConflictException')],
		['a 500', true, answer(500, 'InternalServerError')],
		['a lost connection', true, Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
		[
			'a signature refused before the clock was corrected',
			true,
			answer(400, 'InvalidSignatureException', otherClock),
		],
		['another refused signature', false, answer(400, 'InvalidSignatureException')],
		['a missing permission', false, answer(400, 'AccessDeniedException')],
		['a 501', false, answer(501)],
		['an aborted request', false, Object.assign(new Error('Request aborted'), { name: 'AbortError' })],
		['a TypeError', false, new TypeError('undefined is not a function')],
	];
	for (const [what, again, failure] of failures) {
		test(`${what} beside other requests is ${again ? 'sent again' : 'thrown, and not sent again'}`, async () => {
			let requests = 0;
			// One attempt in the SDK, so each request here is one that the store sent.
			const store = sdkStore(async () => {
				if (++requests !== 2) return answer(200);
				if (failure instanceof Error) throw failure;
				return failure;
			}, 1);
			const [{ status }] = await Promise.allSettled([store.putBatch(entries(4 * 25))]);
			assert.deepEqual(
				{ status, requests },
				again ? { status: 'fulfilled', requests: 5 } : { status: 'rejected', requests: 4 },
			);
		});
	}

	test('a thrown value that is not an Error reaches the caller', async () => {
		const { store } = awsStore('t', options);
		store.docClient = { send: () => Promise.reject(null) };
		const [result] = await Promise.allSettled([store.putBatch(entries(50))]);
		assert.deepEqual(result, { status: 'rejected', reason: null });
	});

	test('an error that no retry can fix wins over throttled entries, and an oversized item is ItemTooLarge', async () => {
		for (const [type, message, name] of [
			['AccessDeniedException', 'not authorized', 'AccessDeniedException'],
			['ValidationException', 'Item size has exceeded the maximum allowed size', KVStoreErrors.ItemTooLarge],
		]) {
			let requests = 0;
			const store = sdkStore(async () => {
				requests++;
				const [status, error] = requests === 4 ? [400, type] : [400, 'ProvisionedThroughputExceededException'];
				return { status, body: { __type: `com.amazonaws.dynamodb.v20120810#${error}`, message } };
			}, 1);
			await assert.rejects(store.putBatch(entries(4 * 25)), { name });
			assert.equal(requests, 4, 'nothing is sent again');
		}
	});

	test('four parallel calls on one store survive the loss of every connection', async () => {
		let cut = false;
		let inFlight = 0;
		// The calls share the retry budget of one SDK client.
		const store = sdkStore(async () => {
			const lost = !cut;
			inFlight++;
			await new Promise((resolve) => setTimeout(resolve, 50));
			inFlight--;
			if (lost) {
				cut = true;
				throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
			}
			return { status: 200, body: {} };
		});
		const calls = await Promise.allSettled(Array.from({ length: 4 }, () => store.putBatch(entries(1000))));
		assert.deepEqual(
			calls.map((c) => (c.status === 'rejected' ? c.reason.code : c.status)),
			Array(4).fill('fulfilled'),
		);
		assert.equal(inFlight, 0);
	});
});

// ── Errors ──────────────────────────────────────────────────────────────────

describe('the 400 KB overflow is a distinct ItemTooLarge error', () => {
	test("AWS: put re-maps DynamoDB's oversized ValidationException to ItemTooLarge; an unrelated one passes through", async () => {
		const big = awsStore('kv', undefined, () =>
			ddbError('ValidationException', 'Item size has exceeded the maximum allowed size'),
		);
		const e = await rejects(big.store.put('a', 'x'), KVStoreErrors.ItemTooLarge);
		assert.match(e.message, /400 KB/);
		const other = awsStore('kv', undefined, () => ddbError('ValidationException', 'Something else'));
		try {
			await other.store.put('a', 'x');
			assert.fail('expected a throw');
		} catch (err) {
			assert.equal((err as Error).name, 'ValidationException');
		}
	});

	test('mock: put rejects an oversized item with ItemTooLarge', async () => {
		const mock = new KVStore(testScope(), 'kv');
		await rejects(mock.put('a', 'x'.repeat(400 * 1024 + 1)), KVStoreErrors.ItemTooLarge);
	});
});

describe('readValidation behaves identically on the mock and the AWS runtime', () => {
	const v2 = z.object({ id: z.string(), total: z.number(), currency: z.string().default('USD') });
	const legacy = { id: 'o1', total: 10, extra: 'kept' };

	test("'coerce' fills the default and keeps unknown keys on both", async () => {
		const { store } = awsStore('t', { schema: v2, key: { partitionKey: 'id' } }, () => ({ Item: { ...legacy } }));
		assert.deepEqual(await store.get({ id: 'o1' }), { id: 'o1', total: 10, extra: 'kept', currency: 'USD' });
		const scope = testScope();
		await new KVStore<any>(scope, 't').put('o1', legacy);
		assert.deepEqual(await new KVStore(scope, 't', { schema: v2 }).get('o1'), { ...legacy, currency: 'USD' });
	});

	test("'coerce' replaces a nested array while keeping undeclared fields outside the array", async () => {
		const schema = z.object({
			metrics: z.object({ scores: z.array(z.string().regex(/^\d+$/).transform(Number)) }),
		});
		const stored = { metrics: { scores: ['1', '2'], label: 'kept' }, extra: 'kept' };
		const expected = { metrics: { scores: [1, 2], label: 'kept' }, extra: 'kept' };
		const scope = testScope();
		const raw = new KVStore<typeof stored>(scope, 't');
		await raw.put('o1', stored);

		const mock = new KVStore(scope, 't', { schema });
		const { store: aws } = awsStore('t', { schema }, () => ({ Item: { _bkv_pk: 'o1', ...stored } }));
		for (const store of [mock, aws]) {
			assert.deepEqual(await store.get('o1'), expected);
		}

		const off = new KVStore(scope, 't', { schema, readValidation: 'off' });
		assert.deepEqual(await off.get('o1'), stored);
	});

	test("'coerce' uses the schema order without reattaching undeclared fields to array elements", async () => {
		const schema = z.object({
			entries: z.array(z.object({ id: z.string() })).transform((entries) => [...entries].reverse()),
		});
		const stored = { entries: [{ id: 'a', note: 'first' }, { id: 'b', note: 'second' }], extra: 'kept' };
		const expected = { entries: [{ id: 'b' }, { id: 'a' }], extra: 'kept' };
		const scope = testScope();
		await new KVStore<typeof stored>(scope, 't').put('o1', stored);
		const mock = new KVStore(scope, 't', { schema });
		const { store: aws } = awsStore('t', { schema }, () => ({ Item: { _bkv_pk: 'o1', ...stored } }));
		for (const store of [mock, aws]) {
			assert.deepEqual(await store.get('o1'), expected);
		}
	});

	test("'coerce' uses the schema output when a field changes between an array and a scalar", async () => {
		const schema = z.object({
			parts: z.string().transform((value) => value.split(',')),
			joined: z.array(z.string()).transform((items) => items.join(',')),
		});
		const stored = { parts: 'a,b', joined: ['c', 'd'], extra: 'kept' };
		const expected = { parts: ['a', 'b'], joined: 'c,d', extra: 'kept' };
		const scope = testScope();
		await new KVStore<typeof stored>(scope, 't').put('o1', stored);
		const mock = new KVStore(scope, 't', { schema });
		const { store: aws } = awsStore('t', { schema }, () => ({ Item: { _bkv_pk: 'o1', ...stored } }));
		for (const store of [mock, aws]) {
			assert.deepEqual(await store.get('o1'), expected);
		}
	});

	test("'off' returns the raw row; 'strict' throws on both", async () => {
		const off = awsStore('t', { schema: v2, key: { partitionKey: 'id' }, readValidation: 'off' }, () => ({
			Item: { ...legacy },
		}));
		assert.deepEqual(await off.store.get({ id: 'o1' }), legacy);
		const strict = awsStore('t', { schema: v2, key: { partitionKey: 'id' }, readValidation: 'strict' }, () => ({
			Item: { id: 'o1', total: 'x' },
		}));
		await rejects(strict.store.get({ id: 'o1' }), KVStoreErrors.ValidationFailed);
	});
});

// A bad `order`, an unknown index, a bad `indexes` option, a batch with one bad
// key, and the message of a failed condition. Each fails the same way in both
// runtimes, and the AWS runtime fails before it calls DynamoDB.

describe('a bad order, an unknown index and a bad indexes option fail the same way in both runtimes', () => {
	const schema = z.object({ handle: z.string(), postId: z.string(), status: z.string().optional() });
	const options = {
		schema,
		key: { partitionKey: 'handle', sortKey: 'postId' },
		indexes: { byStatus: { partitionKey: 'status', sortKey: 'postId' } },
	};
	const where = { handle: { equals: 'a' } };

	/** Run `call` on a mock store and on an AWS store. Both reject with the same InvalidQuery message, and DynamoDB gets no call. */
	async function rejectsOnBoth(id: string, storeOptions: any, call: (store: any) => unknown): Promise<string> {
		const aws = awsStore(id, storeOptions);
		const messages: string[] = [];
		for (const store of [mockStore(id, storeOptions), aws.store]) {
			messages.push((await rejects(() => call(store), KVStoreErrors.InvalidQuery)).message);
		}
		assert.equal(messages[0], messages[1]);
		assert.equal(aws.sent.length, 0);
		return messages[0];
	}

	test("query() rejects an order other than 'asc' and 'desc'", async () => {
		assert.match(
			await rejectsOnBoth('order-text', options, (store) =>
				Array.fromAsync(store.query({ where, order: 'DESC' })),
			),
			/query\(\) order must be 'asc' or 'desc' \(received 'DESC'\)$/,
		);
		assert.match(
			await rejectsOnBoth('order-number', options, (store) => Array.fromAsync(store.query({ where, order: -1 }))),
			/\(received number\)$/,
		);
	});

	test('an order of null or undefined reads ascending, and desc reads descending', async () => {
		const mock = mockStore('order-ok', options);
		await mock.put({ handle: 'a', postId: 'p1' }, {});
		await mock.put({ handle: 'a', postId: 'p2' }, {});
		const postIds = async (order: unknown) =>
			(await Array.fromAsync(mock.query({ where, order }))).map((entry: any) => entry.key.postId);
		assert.deepEqual(await postIds(null), ['p1', 'p2']);
		assert.deepEqual(await postIds(undefined), ['p1', 'p2']);
		assert.deepEqual(await postIds('desc'), ['p2', 'p1']);

		const { store, input } = awsStore('order-ok', options, () => ({ Items: [] }));
		await Array.fromAsync(store.query({ where, order: null }));
		await Array.fromAsync(store.query({ where, order: 'desc' }));
		assert.notEqual(input(0).ScanIndexForward, false);
		assert.equal(input(1).ScanIndexForward, false);
	});

	test('query() on an unknown index lists the declared indexes', async () => {
		const call = (store: any) =>
			Array.fromAsync(store.query({ index: 'byStats', where: { status: { equals: 'open' } } }));
		assert.match(
			await rejectsOnBoth('index-list', options, call),
			/Index 'byStats' not found; declared indexes: 'byStatus'$/,
		);
		const { indexes: _indexes, ...noIndexes } = options;
		assert.match(
			await rejectsOnBoth('index-none', noIndexes, call),
			/Index 'byStats' not found; declared indexes: none$/,
		);
	});

	test('the constructor rejects indexes given as an array, and takes null as no indexes', async () => {
		const arrayIndexes = { ...options, indexes: [{ partitionKey: 'status', sortKey: 'postId' }] };
		const messages: string[] = [];
		for (const build of [
			() => mockStore('indexes-array', arrayIndexes),
			() => awsStore('indexes-array', arrayIndexes),
		]) {
			messages.push((await rejects(build, KVStoreErrors.InvalidQuery)).message);
		}
		assert.equal(messages[0], messages[1]);
		assert.match(messages[0], /indexes must be an object keyed by index name, .*\(received an array\)$/);

		mockStore('indexes-null', { ...options, indexes: null });
		awsStore('indexes-null', { ...options, indexes: null });
	});

	test('the constructor rejects an index name that DynamoDB rejects, with the same message, and takes a valid one', async () => {
		const index = { partitionKey: 'status', sortKey: 'postId' };
		const cases: [string, RegExp][] = [
			['g', /index name 'g' is not valid in DynamoDB: .*3 to 255 characters.*\(it has 1 character\)$/],
			['ab', /index name 'ab' .*\(it has 2 characters\)$/],
			['by owner', /index name 'by owner' .*\(it contains " "\)$/],
			['by/owner', /index name 'by\/owner' .*\(it contains "\/"\)$/],
			['x'.repeat(256), /\(it has 256 characters\)$/],
		];
		for (const [name, expected] of cases) {
			const bad = { ...options, indexes: { byStatus: index, [name]: index } };
			const messages: string[] = [];
			for (const build of [() => mockStore('index-name', bad), () => awsStore('index-name', bad)]) {
				messages.push((await rejects(build, KVStoreErrors.InvalidQuery)).message);
			}
			assert.equal(messages[0].replace(/'kv-parity-[^']*'/, ''), messages[1].replace(/'kv-parity-[^']*'/, ''));
			assert.match(messages[0], /KVStore 'kv-parity-[^']*index-name'/);
			assert.match(messages[0], expected);
		}

		for (const name of ['abc', 'by_owner.v2-1', 'x'.repeat(255)]) {
			const good = { ...options, indexes: { [name]: index } };
			mockStore('index-name-ok', good);
			awsStore('index-name-ok', good);
		}
	});

	test('a deleteBatch() with one bad key deletes nothing', async () => {
		const keys = [{ handle: 'a', postId: 'p1' }, 'b'];
		const mock = mockStore('batch-one-bad-key', options);
		await mock.put({ handle: 'a', postId: 'p1' }, {});
		await rejects(mock.deleteBatch(keys), KVStoreErrors.InvalidQuery);
		assert.notEqual(await mock.get({ handle: 'a', postId: 'p1' }), null);

		const aws = awsStore('batch-one-bad-key', options);
		await rejects(aws.store.deleteBatch(keys), KVStoreErrors.InvalidQuery);
		assert.equal(aws.sent.length, 0);
	});

	test('a failed condition has the same message in both runtimes, and the message names the error', async () => {
		const mock = mockStore('conflict-message');
		await mock.put('k', 'v');
		const aws = awsStore('conflict-message', undefined, () =>
			ddbError('ConditionalCheckFailedException', 'The conditional request failed'),
		);
		for (const store of [mock, aws.store]) {
			const error = await rejects(
				store.put('k', 'v2', { ifNotExists: true }),
				KVStoreErrors.ConditionalCheckFailed,
			);
			assert.equal(error.message, 'ConditionalCheckFailedException: The conditional request failed');
		}
	});
});

describe('the mock stores and returns copies that went through the DocumentClient marshaller', () => {
	const options = { key: { partitionKey: 'pk', sortKey: 'sk' } };
	const key = { pk: 'a', sk: '1' };

	test('changing a value after put() does not change the stored item', async () => {
		const store = mockStore('copy-put', options);
		const value = { ...key, tags: ['x'] };
		await store.put(key, value);
		value.tags.push('changed-after-put');
		assert.deepEqual((await store.get(key)).tags, ['x']);
	});

	test('changing an item returned by get(), getBatch(), query() or scan() does not change the stored item', async () => {
		const store = mockStore('copy-read', options);
		await store.put(key, { ...key, tags: ['x'] });
		(await store.get(key)).tags.push('1');
		(await store.getBatch([key]))[0].tags.push('2');
		const [queried]: any[] = await Array.fromAsync(store.query({ where: { pk: { equals: 'a' } } }));
		queried.value.tags.push('3');
		const [scanned]: any[] = await Array.fromAsync(store.scan());
		scanned.value.tags.push('4');
		assert.deepEqual((await store.get(key)).tags, ['x']);
	});

	test('putBatch() stores a copy too', async () => {
		const store = mockStore('copy-batch', options);
		const value = { ...key, tags: ['x'] };
		await store.putBatch([{ key, value }]);
		value.tags.push('changed-after-put');
		assert.deepEqual((await store.get(key)).tags, ['x']);
	});

	test('values the marshaller rejects fail on put() and putBatch(), and nothing is written', async () => {
		const store = mockStore('reject', options);
		class Point {
			x = 1;
		}
		const rejected: unknown[] = [
			new Set(),
			new Date(0),
			Number.NaN,
			Number.POSITIVE_INFINITY,
			new Point(),
			/re/,
			Number.MAX_SAFE_INTEGER + 1,
		];
		for (const data of rejected) {
			await rejects(store.put(key, { ...key, data }), KVStoreErrors.ValidationFailed);
			await rejects(store.putBatch([{ key, value: { ...key, data } }]), KVStoreErrors.ValidationFailed);
		}
		assert.equal(await store.get(key), null);
	});

	test('undefined is dropped at any depth, as by the AWS client', async () => {
		const store = mockStore('undefined', options);
		await store.put(key, { ...key, data: { a: undefined, b: 1 }, list: [1, undefined, 2] });
		assert.deepEqual(await store.get(key), { ...key, data: { b: 1 }, list: [1, 2] });
	});

	test('a rejected put() leaves the existing item unchanged', async () => {
		const store = mockStore('reject-keeps', options);
		await store.put(key, { ...key, tags: ['x'] });
		await assert.rejects(store.put(key, { ...key, data: new Set() }));
		assert.deepEqual((await store.get(key)).tags, ['x']);
	});

	test('values the marshaller converts read back converted: Map as an object, -0 as 0, bigint as a number', async () => {
		const store = mockStore('converted', options);
		await store.put(key, { ...key, data: { m: new Map([['a', 1]]), z: -0, n: 1n } });
		const back = (await store.get(key)).data;
		assert.deepEqual(back, { m: { a: 1 }, z: 0, n: 1 });
		assert.ok(Object.is(back.z, 0));
	});

	test('a non-empty Set reads back as a Set, as on AWS', async () => {
		const store = mockStore('set', options);
		await store.put(key, { ...key, data: new Set(['a', 'b']) });
		assert.deepEqual((await store.get(key)).data, new Set(['a', 'b']));
	});

	test('the 400 KB check counts the elements of a Set', async () => {
		const store = mockStore('set-size', options);
		const big = new Set(Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(10_000, 'x')));
		await assert.rejects(store.put(key, { ...key, data: big }), (e: unknown) =>
			isBlocksError(e, KVStoreErrors.ItemTooLarge),
		);
	});

	test('a plain string value still round-trips', async () => {
		const store = mockStore('string');
		await store.put('k', 'v');
		assert.equal(await store.get('k'), 'v');
	});
});

describe('inputs DynamoDB rejects fail the same way on the mock and the AWS runtime, before any request', () => {
	const options = {
		key: { partitionKey: 'pk', sortKey: 'sk' },
		indexes: { byTag: { partitionKey: 'tag', sortKey: 'at' } },
	};
	const key = (pk: string, sk = 's') => ({ pk, sk });

	async function failsOnBoth(id: string, name: string, call: (store: any) => unknown): Promise<string> {
		const aws = awsStore(id, options);
		const messages: string[] = [];
		for (const store of [mockStore(id, options), aws.store]) {
			messages.push((await rejects(() => call(store), name)).message);
		}
		assert.equal(messages[0], messages[1], 'mock and AWS must produce the same message');
		assert.equal(aws.sent.length, 0, 'the AWS runtime must reject before calling DynamoDB');
		return messages[0];
	}

	function nestedMaps(levels: number): unknown {
		let value: unknown = 'leaf';
		for (let i = 0; i < levels; i++) value = { n: value };
		return value;
	}

	/** `levels` lists, each holding the next; the innermost is empty. */
	function nestedLists(levels: number): unknown {
		let value: unknown = [];
		for (let i = 1; i < levels; i++) value = [value];
		return value;
	}

	test('putBatch() with two entries sharing a key in one request is rejected and writes nothing', async () => {
		const entries = [
			{ key: key('a'), value: { n: 1 } },
			{ key: key('b'), value: {} },
			{ key: key('a'), value: { n: 2 } },
		];
		assert.match(
			await failsOnBoth('dup-put', KVStoreErrors.InvalidQuery, (store) => store.putBatch(entries)),
			/putBatch was given the same key at index 0 and index 2, which fall in the same DynamoDB request; DynamoDB rejects a request that repeats a key$/,
		);
		const store = mockStore('dup-put-nothing', options);
		await assert.rejects(store.putBatch(entries));
		assert.deepEqual(await Array.fromAsync(store.scan()), []);
	});

	test('getBatch() and deleteBatch() with the same key twice are rejected', async () => {
		assert.match(
			await failsOnBoth('dup-get', KVStoreErrors.InvalidQuery, (store) => store.getBatch([key('a'), key('a')])),
			/getBatch was given the same key at index 0 and index 1/,
		);
		assert.match(
			await failsOnBoth('dup-delete', KVStoreErrors.InvalidQuery, (store) =>
				store.deleteBatch([key('a'), key('a')]),
			),
			/deleteBatch was given the same key at index 0 and index 1/,
		);
	});

	test('keys that differ only in the sort key are not duplicates', async () => {
		const store = mockStore('dup-distinct', options);
		await store.putBatch([
			{ key: key('a', 's1'), value: {} },
			{ key: key('a', 's2'), value: {} },
		]);
		assert.equal((await store.getBatch([key('a', 's1'), key('a', 's2')])).length, 2);
	});

	test('a key repeated in a later DynamoDB request is allowed, and the later write wins', async () => {
		// putBatch() sends 25 writes per request and getBatch() 100 keys. DynamoDB
		// rejects a repeat only within one request.
		const writes = Array.from({ length: 30 }, (_, i) => ({ key: key(`k${i}`), value: { n: i } }));
		writes[26] = { key: key('k0'), value: { n: 26 } };
		const reads = Array.from({ length: 101 }, (_, i) => key(`k${i}`));
		reads[100] = key('k0');

		const aws = awsStore('dup-next-request', options);
		await aws.store.putBatch(writes);
		await aws.store.getBatch(reads);
		await aws.store.deleteBatch(writes.map((w) => w.key));
		assert.equal(aws.sent.length, 2 + 2 + 2, 'two requests per batch call');

		const store = mockStore('dup-next-request', options);
		await store.putBatch(writes);
		assert.equal((await store.get(key('k0'))).n, 26);
		assert.equal((await store.getBatch(reads)).length, 101);

		const sameRequest = writes.map((w, i) => (i === 27 ? writes[26] : w));
		assert.match(
			await failsOnBoth('dup-same-later-request', KVStoreErrors.InvalidQuery, (s) => s.putBatch(sameRequest)),
			/same key at index 26 and index 27, which fall in the same DynamoDB request/,
		);
	});

	test('a sort key over 1,024 bytes or a partition key over 2,048 bytes is rejected, counted in UTF-8 bytes', async () => {
		assert.match(
			await failsOnBoth('long-sk', KVStoreErrors.ValidationFailed, (store) =>
				store.put(key('a', 's'.repeat(1025)), {}),
			),
			/key field 'sk' is 1025 bytes; DynamoDB allows at most 1024 bytes$/,
		);
		assert.match(
			await failsOnBoth('long-sk-utf8', KVStoreErrors.ValidationFailed, (store) =>
				store.put(key('a', 'é'.repeat(513)), {}),
			),
			/key field 'sk' is 1026 bytes/,
		);
		assert.match(
			await failsOnBoth('long-pk', KVStoreErrors.ValidationFailed, (store) => store.get(key('p'.repeat(2049)))),
			/key field 'pk' is 2049 bytes; DynamoDB allows at most 2048 bytes$/,
		);
		assert.match(
			await failsOnBoth('long-query-sk', KVStoreErrors.ValidationFailed, (store) =>
				Array.fromAsync(store.query({ where: { pk: { equals: 'a' }, sk: { greaterThan: 's'.repeat(1025) } } })),
			),
			/key field 'sk' is 1025 bytes/,
		);

		const store = mockStore('long-at-limit', options);
		await store.put(key('p'.repeat(2048), 's'.repeat(1024)), {});
		const strings = mockStore('long-string-store');
		await strings.put('p'.repeat(2048), 'v');
		await assert.rejects(strings.put('p'.repeat(2049), 'v'), (e: unknown) =>
			isBlocksError(e, KVStoreErrors.ValidationFailed),
		);
	});

	test('an indexed field over its key size limit is rejected; a missing indexed field is allowed', async () => {
		assert.match(
			await failsOnBoth('long-index-pk', KVStoreErrors.ValidationFailed, (store) =>
				store.put(key('a'), { tag: 't'.repeat(2049) }),
			),
			/indexed field 'tag' \(index 'byTag'\) is 2049 bytes; DynamoDB allows at most 2048 bytes$/,
		);
		assert.match(
			await failsOnBoth('long-index-sk', KVStoreErrors.ValidationFailed, (store) =>
				store.putBatch([{ key: key('a'), value: { tag: 't', at: 'x'.repeat(1025) } }]),
			),
			/indexed field 'at' \(index 'byTag'\) is 1025 bytes; DynamoDB allows at most 1024 bytes$/,
		);
		await mockStore('no-index-field', options).put(key('a'), {});
	});

	test('lists or maps nested 32 levels deep are rejected; 31 levels are accepted', async () => {
		assert.match(
			await failsOnBoth('nest-32', KVStoreErrors.ValidationFailed, (store) =>
				store.put(key('a'), { nested: nestedMaps(32) }),
			),
			/a value nests lists or maps more than 32 levels deep, which DynamoDB cannot store$/,
		);
		let list: unknown = [];
		for (let i = 0; i < 31; i++) list = [list];
		assert.deepEqual(list, nestedLists(32));
		await failsOnBoth('nest-32-list', KVStoreErrors.ValidationFailed, (store) => store.put(key('a'), { list }));
		// A string store keeps a non-object value in one attribute, so a list counts from there.
		await assert.rejects(mockStore('nest-32-string-store').put('k', list), (e: unknown) =>
			isBlocksError(e, KVStoreErrors.ValidationFailed),
		);
		await mockStore('nest-31-string-store').put('k', nestedLists(31));

		await mockStore('nest-31', options).put(key('a'), { nested: nestedMaps(31) });
	});

	test("a 'between' with the bounds reversed is rejected; equal bounds are allowed", async () => {
		assert.match(
			await failsOnBoth('between-reversed', KVStoreErrors.InvalidQuery, (store) =>
				Array.fromAsync(store.query({ where: { pk: { equals: 'a' }, sk: { between: ['z', 'a'] } } })),
			),
			/'between' on 'sk' takes the lower bound first; the first value is greater than the second$/,
		);
		const store = mockStore('between-equal', options);
		await store.put(key('a', 'm'), {});
		assert.equal(
			(await Array.fromAsync(store.query({ where: { pk: { equals: 'a' }, sk: { between: ['m', 'm'] } } })))
				.length,
			1,
		);
	});

	test("sort-key ranges and order follow DynamoDB's UTF-8 byte order", async () => {
		// '\uFF61' sorts after '\u{1F600}' in UTF-16 but before it in UTF-8, which is DynamoDB's order.
		const store = mockStore('utf8-order', options);
		for (const sk of ['\u{1F601}', '\uFF61', '\u{1F600}', '\uFFFD']) await store.put(key('u', sk), {});
		const sortKeys = (entries: any[]) => entries.map((e) => e.key.sk);
		assert.deepEqual(sortKeys(await Array.fromAsync(store.query({ where: { pk: { equals: 'u' } } }))), [
			'\uFF61',
			'\uFFFD',
			'\u{1F600}',
			'\u{1F601}',
		]);
		const inRange = store.query({ where: { pk: { equals: 'u' }, sk: { between: ['\uFF61', '\u{1F600}'] } } });
		assert.deepEqual(sortKeys(await Array.fromAsync(inRange)), ['\uFF61', '\uFFFD', '\u{1F600}']);
		const above = store.query({ where: { pk: { equals: 'u' }, sk: { greaterThan: '\uFFFD' } } });
		assert.deepEqual(sortKeys(await Array.fromAsync(above)), ['\u{1F600}', '\u{1F601}']);
	});

	test('a value the DocumentClient cannot marshal is a named ValidationFailed error, with the field path', async () => {
		class Point {
			x = 1;
		}
		class Tags extends Set<string> {}
		class Fields extends Map<string, number> {}
		const cases: [string, unknown, RegExp][] = [
			['nan', Number.NaN, /: value field 'data' holds NaN, which DynamoDB cannot store$/],
			['inf', Number.NEGATIVE_INFINITY, /: value field 'data' holds -Infinity, which/],
			['date', new Date(0), /: value field 'data' holds a Date, which/],
			['symbol', Symbol('s'), /: value field 'data' holds a symbol, which/],
			['class', new Point(), /: value field 'data' holds an instance of Point, which/],
			['empty-set', new Set(), /: value field 'data' holds an empty Set, which/],
			['set-nan', new Set([1, Number.NaN]), /: value field 'data' holds NaN, which/],
			['unsafe', 2 ** 53 + 2, /: value field 'data' holds the number 9007199254740994, outside Number\.MIN_SAFE/],
			['1e21', 1e21, /: value field 'data' holds the number 1e\+21, outside/],
			['neg-1e21', -1e21, /: value field 'data' holds the number -1e\+21, outside/],
			['nested', { list: [1, { at: Number.NaN }] }, /: value field 'data\.list\[1\]\.at' holds NaN, which/],
			['map', new Map([['m', new Date(0)]]), /: value field 'data\.m' holds a Date, which/],
			[
				'constructor-field',
				{ constructor: 'Toyota' },
				/: value field 'data' holds an object with a field named 'constructor', which/,
			],
			['set-of-booleans', new Set([true]), /: value field 'data' holds a Set of boolean values, which/],
			['set-of-objects', new Set([{}]), /: value field 'data' holds a Set of objects, which/],
			['set-of-undefined', new Set([undefined]), /: value field 'data' holds an empty Set, which/],
			['set-subclass', new Tags(['a']), /: value field 'data' holds an instance of Tags, which/],
			['map-subclass', new Fields([['a', 1]]), /: value field 'data' holds an instance of Fields, which/],
			['boxed-nan', new Number(Number.NaN), /: value field 'data' holds NaN, which/],
		];
		for (const [id, data, message] of cases) {
			const error = await rejects(
				mockStore(`unmarshallable-cause-${id}`, options).put(key('a'), { data }),
				KVStoreErrors.ValidationFailed,
			);
			assert.ok(error.cause instanceof Error, `${id}: the marshaller's error is kept as cause`);
			assert.ok(!Object.keys(error).includes('cause'), `${id}: cause is not enumerable`);
			assert.match(
				await failsOnBoth(`unmarshallable-${id}`, KVStoreErrors.ValidationFailed, (store) =>
					store.put(key('a'), { data }),
				),
				message,
			);
			await failsOnBoth(`unmarshallable-batch-${id}`, KVStoreErrors.ValidationFailed, (store) =>
				store.putBatch([{ key: key('a'), value: { data } }]),
			);
		}
	});

	test('a non-object value the DocumentClient cannot marshal is rejected on a string store too', async () => {
		for (const [i, value] of [Number.NaN, Number.POSITIVE_INFINITY, new Date(0), Symbol('s'), 1e21].entries()) {
			const aws = awsStore(`unmarshallable-top-${i}`);
			const messages: string[] = [];
			for (const store of [mockStore(`unmarshallable-top-${i}`), aws.store]) {
				messages.push((await rejects(() => store.put('k', value), KVStoreErrors.ValidationFailed)).message);
			}
			assert.equal(messages[0], messages[1]);
			assert.match(messages[0], /: value is .+, which DynamoDB cannot store$/);
			assert.equal(aws.sent.length, 0);
		}
	});

	test('a bigint is stored as a number on both runtimes, so a safe one reads back as a number', async () => {
		const aws = awsStore('bigint', options);
		await aws.store.put(key('a'), { n: 10n });
		assert.equal(aws.input().Item.n, 10n, 'the AWS runtime sends the bigint, which DynamoDB stores as a number');
		const store = mockStore('bigint', options);
		await store.put(key('a'), { n: 10n });
		assert.equal((await store.get(key('a'))).n, 10);
	});

	test('a number key, query operand or cursor value outside the safe integer range is rejected', async () => {
		const numeric = {
			schema: z.object({ pk: z.string(), sk: z.number() }),
			key: { partitionKey: 'pk', sortKey: 'sk' },
		};
		async function bothReject(id: string, call: (store: any) => unknown): Promise<string> {
			const aws = awsStore(id, numeric);
			const messages: string[] = [];
			for (const store of [mockStore(id, numeric), aws.store]) {
				messages.push((await rejects(() => call(store), KVStoreErrors.ValidationFailed)).message);
			}
			assert.equal(messages[0], messages[1]);
			assert.equal(aws.sent.length, 0);
			return messages[0];
		}
		assert.match(
			await bothReject('num-key-put', (store) => store.put({ pk: 'p', sk: 1e21 }, {})),
			/: key field 'sk' is 1e\+21; a number key must be between Number\.MIN_SAFE_INTEGER and Number\.MAX_SAFE_INTEGER$/,
		);
		await bothReject('num-key-get', (store) => store.get({ pk: 'p', sk: -(2 ** 53) - 2 }));
		await bothReject('num-key-query', (store) =>
			Array.fromAsync(store.query({ where: { pk: { equals: 'p' }, sk: { greaterThan: 1e21 } } })),
		);
		await bothReject('num-key-get-batch', (store) => store.getBatch([{ pk: 'p', sk: 1e21 }]));
		await bothReject('num-key-delete-batch', (store) => store.deleteBatch([{ pk: 'p', sk: 1e21 }]));
		// A cursor's key values pass the same check, and a cursor reports a failure as a bad cursor.
		const unsafeCursor = Buffer.from(JSON.stringify({ v: 1, index: null, key: { pk: 'p', sk: 1e21 } })).toString(
			'base64url',
		);
		const aws = awsStore('num-key-cursor', numeric);
		for (const s of [mockStore('num-key-cursor', numeric), aws.store]) {
			await rejects(
				() => Array.fromAsync(s.query({ where: { pk: { equals: 'p' } }, cursor: unsafeCursor })),
				KVStoreErrors.InvalidQuery,
			);
		}
		assert.equal(aws.sent.length, 0);
		const store = mockStore('num-key-safe', numeric);
		await store.put({ pk: 'p', sk: Number.MAX_SAFE_INTEGER }, {});
		await store.put({ pk: 'p', sk: 1.5 }, {});
		assert.equal((await Array.fromAsync(store.query({ where: { pk: { equals: 'p' } } }))).length, 2);
	});

	test('a ttlSeconds whose expiry overflows the safe integer range is rejected', async () => {
		assert.match(
			await failsOnBoth('ttl-overflow', KVStoreErrors.ValidationFailed, (store) =>
				store.put(key('a'), {}, { ttlSeconds: 1e16 }),
			),
			/: put: `ttlSeconds` is too large: the expiry it gives is above Number\.MAX_SAFE_INTEGER seconds \(received 10000000000000000\)$/,
		);
		await failsOnBoth('expires-at-underflow', KVStoreErrors.ValidationFailed, (store) =>
			store.put(key('a'), {}, { expiresAt: -1e300 }),
		);
		await mockStore('ttl-large-ok', options).put(key('a'), {}, { ttlSeconds: 1e9 });
	});

	test('a condition operand the DocumentClient cannot marshal is rejected before any request', async () => {
		assert.match(
			await failsOnBoth('cond-value-nan', KVStoreErrors.ValidationFailed, (store) =>
				store.put(key('a'), { n: 1 }, { ifValueEquals: Number.NaN }),
			),
			/: ifValueEquals is NaN, which DynamoDB cannot store$/,
		);
		assert.match(
			await failsOnBoth('cond-fields-date', KVStoreErrors.ValidationFailed, (store) =>
				store.delete(key('a'), { ifFieldEquals: { at: new Date(0) } }),
			),
			/: ifFieldEquals field 'at' holds a Date, which DynamoDB cannot store$/,
		);
	});
});

describe('the mock measures item size the way DynamoDB does', () => {
	const options = { key: { partitionKey: 'id' } };

	test('a list of empty lists over 400 KB by DynamoDB sizing is rejected though its JSON is about 300 KB', async () => {
		const store = mockStore('size-lists', options);
		await assert.rejects(
			store.put({ id: '1' }, { lists: Array.from({ length: 102_400 }, () => []) }),
			(e: unknown) => isBlocksError(e, KVStoreErrors.ItemTooLarge),
		);
	});

	test('an item of exactly 409,600 DynamoDB bytes is accepted, and one byte more is not', async () => {
		const store = mockStore('size-exact', options);
		// 'id' + '1' + 'blob' = 7 bytes of names and key value.
		await store.put({ id: '1' }, { blob: 'x'.repeat(409_600 - 7) });
		await assert.rejects(store.put({ id: '1' }, { blob: 'x'.repeat(409_600 - 6) }), (e: unknown) =>
			isBlocksError(e, KVStoreErrors.ItemTooLarge),
		);
	});

	test('an attribute set to undefined does not count toward the size, as the AWS client leaves it out', async () => {
		const store = mockStore('size-undefined', options);
		// 7 bytes of names and key value, plus 'meta' (4) and an empty map's overhead (3).
		await store.put({ id: '1' }, { blob: 'x'.repeat(409_600 - 7 - 7), note: undefined, meta: { tag: undefined } });
	});
});

// ── Increment ───────────────────────────────────────────────────────────────

describe('increment', () => {
	const counters = { schema: z.object({ id: z.string(), count: z.number() }), key: { partitionKey: 'id' } };
	const orders = {
		schema: z.object({ id: z.string(), title: z.string(), stock: z.number().int(), score: z.number().optional() }),
		key: { partitionKey: 'id' },
		indexes: { byScore: { partitionKey: 'title', sortKey: 'score' } },
	};

	test('AWS sends one UpdateItem with ADD under the field-type condition, and returns the new value', async () => {
		const { store, input } = awsStore('kv', undefined, () => ({ Attributes: { count: 6 } }));
		assert.equal(await store.increment('views', 'count', { by: 5 }), 6);
		assert.deepEqual(input(), {
			Key: { _bkv_pk: 'views' },
			UpdateExpression: 'ADD #field :by',
			ConditionExpression:
				'(attribute_not_exists(#field) OR attribute_type(#field, :number)) AND attribute_not_exists(#value)',
			ExpressionAttributeNames: { '#field': 'count', '#value': '_bkv_value' },
			ExpressionAttributeValues: { ':by': 5, ':number': 'N' },
			ReturnValues: 'UPDATED_NEW',
			ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
		});
	});

	test('a declared key sends its key, and no _bkv_value check; by defaults to 1', async () => {
		const { store, input } = awsStore('c', counters, () => ({ Attributes: { count: 1 } }));
		assert.equal(await store.increment({ id: 'a' }, 'count'), 1);
		assert.deepEqual(input(), {
			Key: { id: 'a' },
			UpdateExpression: 'ADD #field :by',
			ConditionExpression: '(attribute_not_exists(#field) OR attribute_type(#field, :number))',
			ExpressionAttributeNames: { '#field': 'count' },
			ExpressionAttributeValues: { ':by': 1, ':number': 'N' },
			ReturnValues: 'UPDATED_NEW',
			ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
		});
	});

	test('ifExists, or a schema that needs more fields, requires the item on AWS', async () => {
		const plain = awsStore('kv', undefined, () => ({ Attributes: { count: 1 } }));
		await plain.store.increment('views', 'count', { ifExists: true });
		assert.match(plain.input().ConditionExpression, /^attribute_exists\(#pk\) AND /);
		assert.equal(plain.input().ExpressionAttributeNames['#pk'], '_bkv_pk');

		const typed = awsStore('o', orders, () => ({ Attributes: { stock: 4 } }));
		await typed.store.increment({ id: 'a' }, 'stock', { by: -1 });
		assert.match(typed.input().ConditionExpression, /^attribute_exists\(#pk\) AND /);
		assert.equal(typed.input().ExpressionAttributeNames['#pk'], 'id');

		const creatable = awsStore('c', counters, () => ({ Attributes: { count: 1 } }));
		await creatable.store.increment({ id: 'a' }, 'count');
		assert.doesNotMatch(creatable.input().ConditionExpression, /attribute_exists\(#pk\)/);
	});

	test('the mock creates an absent item, adds to it, and keeps its other fields', async () => {
		const views = mockStore('kv');
		assert.equal(await views.increment('views', 'count'), 1);
		assert.equal(await views.increment('views', 'count', { by: 5 }), 6);
		assert.equal(await views.increment('views', 'count', { by: -2 }), 4);
		assert.deepEqual(await views.get('views'), { count: 4 });

		await views.put('page', { title: 'Home', count: 10 });
		assert.equal(await views.increment('page', 'count'), 11);
		assert.equal(await views.increment('page', 'other'), 1);
		assert.deepEqual(await views.get('page'), { title: 'Home', count: 11, other: 1 });

		const typed = mockStore('c', counters);
		assert.equal(await typed.increment({ id: 'a' }, 'count', { by: 3 }), 3);
		assert.deepEqual(await typed.get({ id: 'a' }), { id: 'a', count: 3 });
	});

	test('concurrent increments on the mock lose no update, and survive a reload', async () => {
		const scope = testScope();
		const store = new KVStore<{ count: number }>(scope, 'kv');
		const results = await Promise.all(Array.from({ length: 50 }, () => store.increment('hits', 'count')));
		assert.deepEqual(
			[...results].sort((a, b) => a - b),
			Array.from({ length: 50 }, (_, i) => i + 1),
		);
		assert.deepEqual(await new KVStore<{ count: number }>(scope, 'kv').get('hits'), { count: 50 });
	});

	test('an indexed number field can be incremented, and the index reads the new value', async () => {
		const store = mockStore('o', orders);
		await store.put({ id: 'a' }, { title: 't', stock: 1, score: 10 });
		assert.equal(await store.increment({ id: 'a' }, 'score', { by: 5 }), 15);
		const [entry] = await Array.fromAsync(
			store.query({ index: 'byScore', where: { title: { equals: 't' }, score: { equals: 15 } } }),
		);
		assert.deepEqual((entry as any).value, { id: 'a', title: 't', stock: 1, score: 15 });
	});

	test('both runtimes reject a bad field or by with the same error and message, before any call', async () => {
		const cases: [options: any, call: (s: any) => Promise<unknown>][] = [
			[orders, (s) => s.increment({ id: 'a' }, 'id')],
			[orders, (s) => s.increment({ id: 'a' }, 'title')],
			[orders, (s) => s.increment({ id: 'a' }, '_bkv_ttl')],
			[orders, (s) => s.increment({ id: 'a' }, '__proto__')],
			[orders, (s) => s.increment({ id: 'a' }, '')],
			[orders, (s) => s.increment({ id: 'a' }, 7)],
			[orders, (s) => s.increment({ id: 'a' }, 'stock', { by: 1.5 })],
			[orders, (s) => s.increment({ id: 'a' }, 'stock', { by: Number.NaN })],
			[orders, (s) => s.increment({ id: 'a' }, 'stock', { by: Number.POSITIVE_INFINITY })],
			[orders, (s) => s.increment({ id: 'a' }, 'stock', { by: '1' })],
			[orders, (s) => s.increment({ id: 'a' }, 'stock', { by: 2 ** 53 })],
			[orders, (s) => s.increment('a', 'stock')],
			[undefined, (s) => s.increment({ id: 'a' }, 'count')],
			[{ ...orders, indexes: { byTitle: { partitionKey: 'title' } } }, (s) => s.increment({ id: 'a' }, 'title')],
		];
		for (const [options, call] of cases) {
			const aws = awsStore('t', options);
			const messages: string[] = [];
			for (const s of [mockStore('t', options), aws.store]) {
				messages.push((await rejects(call(s), KVStoreErrors.InvalidQuery)).message);
			}
			assert.equal(messages[0], messages[1]);
			assert.equal(aws.sent.length, 0, `${messages[0]}: no DynamoDB call`);
		}
	});

	test('a null by counts as absent, and an empty key field is a ValidationFailed', async () => {
		const aws = awsStore('kv', undefined, () => ({ Attributes: { count: 1 } }));
		await aws.store.increment('views', 'count', { by: null, ifExists: null });
		assert.equal(aws.input().ExpressionAttributeValues[':by'], 1);
		assert.equal(await mockStore('kv').increment('views', 'count', { by: null }), 1);
		for (const s of [mockStore('kv'), awsStore('kv').store]) {
			await rejects(s.increment('', 'count'), KVStoreErrors.ValidationFailed);
		}
	});

	test('an absent item that may not be created is a 409 that is not retriable, on both', async () => {
		const aws = awsStore('o', orders, () => ddbError('ConditionalCheckFailedException'));
		for (const [s, call] of [
			[mockStore('o', orders), (x: any) => x.increment({ id: 'a' }, 'stock')],
			[aws.store, (x: any) => x.increment({ id: 'a' }, 'stock')],
			[mockStore('kv'), (x: any) => x.increment('a', 'count', { ifExists: true })],
		] as const) {
			const e = await rejects(call(s), KVStoreErrors.ConditionalCheckFailed);
			assert.ok(e instanceof ApiError);
			assert.equal(e.status, 409);
			assert.equal(e.retriable, false);
		}
		assert.equal(await mockStore('o', orders).get({ id: 'a' }), null);
	});

	test('a stored field that is not a number, or a stored value that is not an object, fails the same way on both', async () => {
		const failWith = (item: Record<string, unknown>) => () => {
			const e: any = ddbError('ConditionalCheckFailedException');
			e.Item = item;
			return e;
		};
		const mock = mockStore('kv');
		await mock.put('text', { count: 'x' });
		await mock.put('scalar', 'hello');
		const pairs: [Promise<unknown>, Promise<unknown>][] = [
			[
				mock.increment('text', 'count'),
				awsStore('kv', undefined, failWith({ _bkv_pk: { S: 'text' }, count: { S: 'x' } })).store.increment(
					'text',
					'count',
				),
			],
			[
				mock.increment('scalar', 'count'),
				awsStore(
					'kv',
					undefined,
					failWith({ _bkv_pk: { S: 'scalar' }, _bkv_value: { S: 'hello' } }),
				).store.increment('scalar', 'count'),
			],
		];
		for (const [fromMock, fromAws] of pairs) {
			const a = await rejects(fromMock, KVStoreErrors.ValidationFailed);
			const b = await rejects(fromAws, KVStoreErrors.ValidationFailed);
			assert.equal(a.message, b.message);
		}
		assert.deepEqual(await mock.get('text'), { count: 'x' });
		assert.equal(await mock.get('scalar'), 'hello');
	});

	test("AWS re-maps an UpdateItem's oversized ValidationException to ItemTooLarge", async () => {
		const { store } = awsStore('kv', undefined, () =>
			ddbError('ValidationException', 'Item size to update has exceeded the maximum allowed size'),
		);
		await rejects(store.increment('a', 'count'), KVStoreErrors.ItemTooLarge);
	});
});

// ── appendToList ────────────────────────────────────────────────────────────

describe('appendToList', () => {
	const options = {
		schema: z.object({
			userId: z.string(),
			postId: z.string(),
			title: z.string(),
			status: z.string().optional(),
			expiresAt: z.number().optional(),
			tags: z.array(z.string().min(1)).optional(),
			counts: z.number().optional(),
		}),
		key: { partitionKey: 'userId', sortKey: 'postId' },
		indexes: { byStatus: { partitionKey: 'status' } },
		ttl: 'expiresAt',
	};
	const key = { userId: 'u1', postId: 'p1' };

	test('the mock appends atomically, starts an absent list, and returns the new list', async () => {
		const scope = testScope();
		const mock = new KVStore(scope, 'append-mock', options as never) as any;
		await mock.put(key, { title: 'T' });
		assert.deepEqual(await mock.appendToList(key, 'tags', ['a']), ['a']);
		assert.deepEqual(await mock.appendToList(key, 'tags', ['b', 'c']), ['a', 'b', 'c']);
		assert.deepEqual(await mock.get(key), { userId: 'u1', postId: 'p1', title: 'T', tags: ['a', 'b', 'c'] });

		// Concurrent appends from one process all land, with no lost update.
		await Promise.all(['d', 'e', 'f', 'g'].map((tag) => mock.appendToList(key, 'tags', [tag])));
		const tags = (await mock.get(key)).tags;
		assert.deepEqual([...tags].sort(), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);

		// The append survives a reload from disk.
		const reloaded = new KVStore(scope, 'append-mock', options as never) as any;
		assert.equal((await reloaded.get(key)).tags.length, 7);
	});

	test('the AWS runtime sends one UpdateItem with list_append and returns the new list', async () => {
		const { store, input, sent } = awsStore('append-aws', options, () => ({ Attributes: { tags: ['a', 'b'] } }));
		assert.deepEqual(await store.appendToList(key, 'tags', ['b', undefined]), ['a', 'b']);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].constructor.name, 'UpdateCommand');
		assert.deepEqual(input(), {
			Key: { userId: 'u1', postId: 'p1' },
			UpdateExpression: 'SET #f = list_append(if_not_exists(#f, :empty), :items)',
			ConditionExpression: 'attribute_exists(#pk) AND attribute_not_exists(#v)',
			ExpressionAttributeNames: { '#f': 'tags', '#pk': 'userId', '#v': '_bkv_value' },
			ExpressionAttributeValues: { ':empty': [], ':items': ['b'] },
			ReturnValues: 'UPDATED_NEW',
			ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
		});
	});

	test('both runtimes reject the same bad calls with the same error and message, before any call', async () => {
		const mock = mockStore('append-bad', options);
		await mock.put(key, { title: 'T' });
		const aws = awsStore('append-bad', options);
		const cases: [unknown, unknown, unknown, string][] = [
			['u1', 'tags', ['a'], KVStoreErrors.InvalidQuery],
			[key, '', ['a'], KVStoreErrors.InvalidQuery],
			[key, 42, ['a'], KVStoreErrors.InvalidQuery],
			[key, 'userId', ['a'], KVStoreErrors.InvalidQuery],
			[key, 'postId', ['a'], KVStoreErrors.InvalidQuery],
			[key, 'status', ['a'], KVStoreErrors.InvalidQuery],
			[key, 'expiresAt', ['a'], KVStoreErrors.InvalidQuery],
			[key, 'tags', 'a', KVStoreErrors.InvalidQuery],
			[key, '_bkv_x', ['a'], KVStoreErrors.ValidationFailed],
			[key, '__proto__', ['a'], KVStoreErrors.ValidationFailed],
			[key, 'tags', [JSON.parse('{"__proto__":1}')], KVStoreErrors.ValidationFailed],
			[key, 'tags', [''], KVStoreErrors.ValidationFailed],
			[key, 'tags', [1], KVStoreErrors.ValidationFailed],
			[{ userId: '', postId: 'p1' }, 'tags', ['a'], KVStoreErrors.ValidationFailed],
		];
		for (const [k, field, items, name] of cases) {
			const messages: string[] = [];
			for (const store of [mock, aws.store]) {
				messages.push((await rejects(store.appendToList(k, field, items), name)).message);
			}
			assert.equal(messages[0], messages[1], `same message for ${JSON.stringify([k, field, items])}`);
		}
		assert.equal(aws.sent.length, 0, 'every rejection happens before a DynamoDB call');
		assert.deepEqual(await mock.get(key), { userId: 'u1', postId: 'p1', title: 'T' });
	});

	test('a missing key is a 409 ConditionalCheckFailed that is not retriable, in both runtimes', async () => {
		const mock = mockStore('append-absent', options);
		const aws = awsStore('append-absent', options, () =>
			ddbError('ConditionalCheckFailedException', 'The conditional request failed'),
		);
		for (const store of [mock, aws.store]) {
			const error = await rejects(store.appendToList(key, 'tags', ['a']), KVStoreErrors.ConditionalCheckFailed);
			assert.ok(error instanceof ApiError);
			assert.equal(error.status, 409);
			assert.equal(error.retriable, false);
		}
		assert.equal(await mock.get(key), null, 'the mock creates no item');
	});

	test('a value that is not an object, and a field that is not a list, fail the same way in both runtimes', async () => {
		const mock = mockStore('append-shape');
		await mock.put('s', 'a string');
		await mock.put('o', { tags: 'not a list' });
		const awsString = awsStore('append-shape', undefined, () => {
			const e: any = ddbError('ConditionalCheckFailedException', 'The conditional request failed');
			e.Item = { _bkv_pk: { S: 's' }, _bkv_value: { S: 'a string' } };
			return e;
		});
		const awsNotList = awsStore('append-shape', undefined, () =>
			ddbError('ValidationException', 'An operand in the update expression has an incorrect data type'),
		);
		const notObject = [
			(await rejects(mock.appendToList('s', 'tags', ['a']), KVStoreErrors.ValidationFailed)).message,
			(await rejects(awsString.store.appendToList('s', 'tags', ['a']), KVStoreErrors.ValidationFailed)).message,
		];
		assert.equal(notObject[0], notObject[1]);
		const notList = [
			(await rejects(mock.appendToList('o', 'tags', ['a']), KVStoreErrors.ValidationFailed)).message,
			(await rejects(awsNotList.store.appendToList('o', 'tags', ['a']), KVStoreErrors.ValidationFailed)).message,
		];
		assert.equal(notList[0], notList[1]);
		assert.match(notList[0], /'tags' holds a value that is not a list/);
		assert.equal(await mock.get('s'), 'a string');
	});

	test('an item that grows past 400 KB is ItemTooLarge in both runtimes', async () => {
		const mock = mockStore('append-size');
		await mock.put('k', { blob: [] });
		const aws = awsStore('append-size', undefined, () =>
			ddbError('ValidationException', 'Item size to update has exceeded the maximum allowed size'),
		);
		const big = ['x'.repeat(410 * 1024)];
		for (const store of [mock, aws.store]) {
			await rejects(store.appendToList('k', 'blob', big), KVStoreErrors.ItemTooLarge);
		}
		assert.deepEqual(await mock.get('k'), { blob: [] });
	});

	test('the mock stores a marshalled copy of the appended items and returns a copy of the list', async () => {
		const mock = mockStore('append-copy');
		await mock.put('k', { list: [] });
		const item = { n: 1 };
		const returned = await mock.appendToList('k', 'list', [item]);
		item.n = 2;
		returned.push('changed');
		returned[0].n = 3;
		assert.deepEqual(await mock.get('k'), { list: [{ n: 1 }] });
	});

	test('both runtimes reject items the marshaller rejects with the same named error, before any call', async () => {
		const mock = mockStore('append-marshal');
		await mock.put('k', { list: ['x'] });
		const aws = awsStore('append-marshal');
		for (const bad of [new Set(), new Date(0), Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			const messages: string[] = [];
			for (const store of [mock, aws.store]) {
				messages.push(
					(await rejects(store.appendToList('k', 'list', ['ok', bad]), KVStoreErrors.ValidationFailed))
						.message,
				);
			}
			assert.equal(messages[0], messages[1], `same message for ${String(bad)}`);
			assert.match(messages[0], /: value field 'list\[1\]' holds .*, which DynamoDB cannot store$/);
		}
		assert.equal(aws.sent.length, 0, 'every rejection happens before a DynamoDB call');
		assert.deepEqual(await mock.get('k'), { list: ['x'] });
	});

	test('items that would nest lists or maps more than 32 levels deep fail the same way in both runtimes', async () => {
		const mock = mockStore('append-nest');
		await mock.put('k', { list: [] });
		const aws = awsStore('append-nest');
		let tooDeep: unknown = [];
		for (let i = 2; i < 32; i++) tooDeep = [tooDeep];
		const messages: string[] = [];
		for (const store of [mock, aws.store]) {
			messages.push(
				(await rejects(store.appendToList('k', 'list', [tooDeep]), KVStoreErrors.ValidationFailed)).message,
			);
		}
		assert.equal(messages[0], messages[1]);
		assert.equal(aws.sent.length, 0, 'the AWS runtime rejects before calling DynamoDB');
		let deepest: unknown = [];
		for (let i = 2; i < 31; i++) deepest = [deepest];
		assert.equal((await mock.appendToList('k', 'list', [deepest])).length, 1);
	});
});

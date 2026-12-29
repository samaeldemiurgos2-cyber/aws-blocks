// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChat, realtimeTransport } from './index.chat.js';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function fixture() {
	const requested = deferred<void>();
	const io = deferred<{ unsubscribe(): void; established: Promise<void> }>();
	const confirmation = deferred<void>();
	let runs = 0;
	const sub = {
		established: confirmation.promise,
		detaches: 0,
		unsubscribe() { this.detaches++; },
	};
	const transport = realtimeTransport({
		subscribe: () => { requested.resolve(); return io.promise; },
		sendMessage: async () => { runs++; },
		resume: async () => { runs++; },
	});
	return { transport, io, sub, confirmation, requested: requested.promise, runs: () => runs };
}

for (const order of ['before IO resolves', 'after resolve but before its continuation'] as const) {
	test(`cancelling ${order} detaches once and never signals confirmation`, async () => {
		const { transport, io, sub, confirmation } = fixture();
		const stream = transport.subscribe('chan');
		const aborted = assert.rejects(stream.established, { name: 'AbortError' });
		const pendingRead = stream[Symbol.asyncIterator]().next();
		if (order === 'before IO resolves') stream.unsubscribe();
		io.resolve(sub);
		if (order !== 'before IO resolves') stream.unsubscribe(); // same job; .then has not run
		await aborted; // the inner promise is deliberately still pending
		assert.equal((await pendingRead).done, true);
		stream.unsubscribe();
		assert.equal(sub.detaches, 1);
		// No harness catch on this promise. Node's test runner flags an unhandled rejection.
		confirmation.reject(new Error('late confirmation failure'));
	});
}

test('after attach, readiness still waits for confirmation and unsubscribe is synchronous and idempotent', async () => {
	const { transport, io, sub, confirmation } = fixture();
	const stream = transport.subscribe('chan');
	io.resolve(sub);
	let ready = false;
	const observed = stream.established.then(() => { ready = true; });
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(ready, false);
	confirmation.resolve();
	await observed;
	stream.unsubscribe();
	assert.equal(sub.detaches, 1);
	stream.unsubscribe();
	assert.equal(sub.detaches, 1);
});

test('IO rejection after unsubscribe retains the original error', async () => {
	const { transport, io, sub } = fixture();
	const stream = transport.subscribe('chan');
	const failure = new Error('no handle');
	const rejected = assert.rejects(stream.established, err => err === failure);
	stream.unsubscribe();
	io.reject(failure);
	await rejected;
	assert.equal(sub.detaches, 0);
	assert.equal((await stream[Symbol.asyncIterator]().next()).done, true);
});

for (const { abandon, installed } of [
	{ abandon: 'destroy', installed: false },
	{ abandon: 'newConversation', installed: false },
	{ abandon: 'destroy', installed: true },
	{ abandon: 'newConversation', installed: true },
] as const) {
	test(`createChat: ${abandon} ${installed ? 'after' : 'before'} handle installation abandons the send`, async () => {
		const f = fixture();
		const events: string[] = [];
		const chat = createChat({
			transport: f.transport,
			api: {
				createConversation: async () => ({ conversationId: 'conv' }),
				getConversation: async () => ({ messages: [] }),
			},
			onError: message => events.push(`error: ${message}`),
			onLoadingChange: value => events.push(`loading=${value}`),
			onMessagesChange: () => events.push('messages'),
		});
		const sending = chat.sendMessage('hello');
		await f.requested;
		if (installed) {
			f.io.resolve(f.sub);
			await new Promise<void>(resolve => setImmediate(resolve));
		}
		chat[abandon]();
		events.length = 0; // only observe callbacks after abandonment
		if (installed) f.confirmation.resolve(); // a stale success, not an attach rejection
		else f.io.resolve(f.sub);
		await sending;
		assert.equal(f.runs(), 0);
		assert.equal(f.sub.detaches, 1);
		if (abandon === 'destroy') assert.deepEqual(events, []);
		else {
			assert.equal(chat.isLoading(), false);
			assert.ok(events.every(e => e === 'loading=false'), `unexpected callbacks: ${events}`);
		}
	});
}

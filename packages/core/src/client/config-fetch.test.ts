// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { ASK_AGAIN_MS, fetchConfigJson, GIVE_UP_MS } from './config-fetch.js';

const URL_PATH = '/.blocks-sandbox/config.json';
const CONFIG = { apiUrl: '/cdk-blocks/api' };

interface Sent {
	url: string;
	init: RequestInit;
	aborted: () => boolean;
	respond: (body: string, status?: number) => void;
	fail: () => void;
}

describe('fetchConfigJson', () => {
	const realFetch = globalThis.fetch;
	let sent: Sent[];

	beforeEach(() => {
		sent = [];
		mock.timers.enable({ apis: ['setTimeout'] });
		globalThis.fetch = (url, init = {}) =>
			new Promise<Response>((resolve, reject) => {
				init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
				sent.push({
					url: String(url),
					init,
					aborted: () => init.signal?.aborted === true,
					respond: (body, status = 200) => resolve(new Response(body, { status })),
					fail: () => reject(new TypeError('Failed to fetch')),
				});
			});
	});

	afterEach(() => {
		mock.timers.reset();
		globalThis.fetch = realFetch;
	});

	/** Let the promise callbacks of the last step run, then advance the clock. */
	async function pass(ms: number): Promise<void> {
		await new Promise((r) => setImmediate(r));
		mock.timers.tick(ms);
		await new Promise((r) => setImmediate(r));
	}

	const openCount = () => sent.filter((s) => !s.aborted()).length;

	it('sends one plain request for concurrent calls, and no second one after the answer', async () => {
		const calls = Promise.all([fetchConfigJson(URL_PATH), fetchConfigJson(URL_PATH), fetchConfigJson(URL_PATH)]);
		await pass(ASK_AGAIN_MS - 1);
		sent[0].respond(JSON.stringify(CONFIG));
		assert.deepStrictEqual(await calls, [CONFIG, CONFIG, CONFIG]);
		await pass(ASK_AGAIN_MS + GIVE_UP_MS);
		assert.deepStrictEqual(
			sent.map((s) => [s.url, s.init.cache]),
			[[URL_PATH, undefined]],
		);
	});

	it('gets the config from a second request when the first hangs, and closes the first', async () => {
		const call = fetchConfigJson(URL_PATH);
		await pass(ASK_AGAIN_MS);
		assert.strictEqual(sent.length, 2);
		assert.strictEqual(sent[1].init.cache, 'no-store', 'a cacheable request would wait for the first one');
		assert.strictEqual(sent[0].aborted(), false);
		sent[1].respond(JSON.stringify(CONFIG));
		assert.deepStrictEqual(await call, CONFIG);
		assert.strictEqual(sent[0].aborted(), true);
	});

	it('still takes the first request when it answers late on a slow network', async () => {
		const call = fetchConfigJson(URL_PATH);
		await pass(ASK_AGAIN_MS);
		await pass(GIVE_UP_MS - 1);
		sent[0].respond(JSON.stringify(CONFIG));
		assert.deepStrictEqual(await call, CONFIG);
		assert.strictEqual(sent.length, 2);
	});

	it('rejects when nothing answers, leaves nothing open, and the next call asks again', async () => {
		const call = fetchConfigJson(URL_PATH);
		const rejected = assert.rejects(call, /config\.json did not answer within 65 seconds/);
		await pass(ASK_AGAIN_MS);
		await pass(GIVE_UP_MS);
		await rejected;
		assert.strictEqual(openCount(), 0);

		const next = fetchConfigJson(URL_PATH);
		assert.strictEqual(sent.length, 3);
		sent[2].respond(JSON.stringify(CONFIG));
		assert.deepStrictEqual(await next, CONFIG);
	});

	it('does not make a later call wait for hung requests, and settles the earlier call with its answer', async () => {
		const first = fetchConfigJson(URL_PATH);
		await pass(ASK_AGAIN_MS);
		await pass(ASK_AGAIN_MS);
		const later = fetchConfigJson(URL_PATH);
		assert.strictEqual(sent.length, 3, 'the later call has a request of its own');
		assert.strictEqual(openCount(), 2, 'at most two stay open');
		assert.strictEqual(sent[0].aborted(), false, 'the oldest is the one kept');
		sent[2].respond(JSON.stringify(CONFIG));
		assert.deepStrictEqual(await Promise.all([first, later]), [CONFIG, CONFIG]);
		assert.strictEqual(sent[0].aborted(), true);
	});

	it('gives a call that joined a recent request a new one when that request hangs', async () => {
		void fetchConfigJson(URL_PATH).catch(() => {});
		await pass(ASK_AGAIN_MS);
		await pass(1_000);
		const joined = fetchConfigJson(URL_PATH);
		assert.strictEqual(sent.length, 2);
		await pass(ASK_AGAIN_MS);
		assert.strictEqual(sent.length, 3);
		sent[2].respond(JSON.stringify(CONFIG));
		assert.deepStrictEqual(await joined, CONFIG);
	});

	it('answers undefined at once when offline, and the config once back online', async () => {
		const offline = fetchConfigJson(URL_PATH);
		sent[0].fail();
		assert.strictEqual(await offline, undefined);
		const online = fetchConfigJson(URL_PATH);
		sent[1].respond(JSON.stringify(CONFIG));
		assert.deepStrictEqual(await online, CONFIG);
	});

	it('waits for the other request when one fails', async () => {
		const call = fetchConfigJson(URL_PATH);
		await pass(ASK_AGAIN_MS);
		sent[0].fail();
		await pass(0);
		sent[1].respond(JSON.stringify(CONFIG));
		assert.deepStrictEqual(await call, CONFIG);
	});

	for (const [name, body, status] of [
		['a 404', 'Not Found', 404],
		['a body that is not JSON', '<!doctype html>', 200],
	] as const) {
		it(`answers undefined for ${name} without asking twice, and asks again on the next call`, async () => {
			const call = fetchConfigJson(URL_PATH);
			sent[0].respond(body, status);
			assert.strictEqual(await call, undefined);
			await pass(ASK_AGAIN_MS + GIVE_UP_MS);
			assert.strictEqual(sent.length, 1);
			const next = fetchConfigJson(URL_PATH);
			sent[1].respond(JSON.stringify(CONFIG));
			assert.deepStrictEqual(await next, CONFIG);
		});
	}
});

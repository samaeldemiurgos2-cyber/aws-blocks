// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Who owns what in the chat clients: one session per open conversation, one turn per send. The
// tests drive createChat and useChat through the same hand-settled backend.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createChat, realtimeTransport } from './index.chat.js';
import { type ChatMessage, useChat } from './index.hooks.js';
import type { HistoryRow } from './turn-identity.js';
import type { AgentStreamChunk } from './types.js';

/** Let every pending microtask run. */
function flush(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

interface Call {
	name: string;
	/** The conversation it is for, or the channel. Null while the chat has no conversation. */
	id: string | null;
	resolve(value?: unknown): void;
	reject(err: Error): void;
	settled: boolean;
	/** For a `resume`, the interrupts it answers. */
	answers?: string[];
}

interface Subscription {
	channelId: string;
	open: boolean;
	push(chunk: AgentStreamChunk): void;
	reconnect(): void;
	disconnect(reason: 'error' | 'timeout'): void;
}

type Surface = 'createChat' | 'useChat';
const surfaces: Surface[] = ['createChat', 'useChat'];

/** The part both clients share. `newConversation` exists on createChat only. */
interface Chat {
	sendMessage(text: string): Promise<unknown>;
	resume(interruptId: string): Promise<unknown>;
	loadConversation(id: string): Promise<void>;
	newConversation?(): void;
	destroy(): void;
	getMessages(): ChatMessage[];
	isLoading(): boolean;
	getConversationId(): string | null;
}

interface Callbacks {
	onMessagesChange?(messages: ChatMessage[]): void;
	onLoadingChange?(isLoading: boolean): void;
	onChunk?(chunk: AgentStreamChunk): void;
	onError?(message: string): void;
	onInterrupt?(ids: string[]): void;
}

/**
 * A chat on a backend whose every call waits in `calls` for the test to settle it. A subscription
 * is recorded when its handle arrives, and `open` says whether the chat closed it.
 */
function harness(surface: Surface, callbacks: Callbacks = {}) {
	const calls: Call[] = [];
	const subscriptions: Subscription[] = [];

	function call<T>(
		name: string,
		id: string | null,
		onResolve: (value: unknown) => T,
		answers?: string[],
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const entry: Call = {
				name,
				id,
				answers,
				settled: false,
				resolve(value) {
					entry.settled = true;
					resolve(onResolve(value));
				},
				reject(err) {
					entry.settled = true;
					reject(err);
				},
			};
			calls.push(entry);
		});
	}

	const api = {
		createConversation: () =>
			call('createConversation', null, (value) => ({ conversationId: String(value ?? 'conv-new') })),
		getConversation: (id: string) =>
			call('getConversation', id, (value) => ({
				messages: (value ?? []) as HistoryRow[],
			})),
		getPendingInterrupts: (id: string) =>
			call('getPendingInterrupts', id, (value) => ({
				interrupts: (value ?? []) as { id: string; name: string }[],
			})),
	};
	const send = (id: string | null) => call('send', id, (value) => value);
	const resume = (id: string | null, responses: { interruptId: string }[]) =>
		call(
			'resume',
			id,
			(value) => value,
			responses.map((r) => r.interruptId),
		);

	type Handler =
		| ((chunk: AgentStreamChunk) => void)
		| {
				onMessage(chunk: AgentStreamChunk): void;
				onReconnect?(): void;
				onDisconnect?(reason: 'error' | 'timeout'): void;
		  };
	const subscribe = (channelId: string, handler: Handler) =>
		call('subscribe', channelId, () => {
			const options = typeof handler === 'function' ? { onMessage: handler } : handler;
			const subscription: Subscription = {
				channelId,
				open: true,
				push: (chunk) => options.onMessage(chunk),
				reconnect: () => options.onReconnect?.(),
				disconnect: (reason) => options.onDisconnect?.(reason),
			};
			subscriptions.push(subscription);
			return {
				established: call('established', channelId, () => undefined),
				unsubscribe() {
					subscription.open = false;
				},
			};
		});

	const { onInterrupt, ...shared } = callbacks;
	let chat: Chat;
	if (surface === 'createChat') {
		const created = createChat({
			transport: realtimeTransport({
				subscribe,
				sendMessage: (_channelId, _message, id) => send(id),
				resume: (_channelId, responses, id) => resume(id, responses),
			}),
			api,
			...shared,
			onInterrupt: (interrupts) => onInterrupt?.(interrupts.map((i) => i.interruptId)),
		});
		chat = {
			...created,
			resume: (interruptId) => created.sendMessage({ interruptResponses: [{ interruptId, approved: true }] }),
		};
	} else {
		const created = useChat({
			api: { ...api, sendMessage: (id) => send(id), resume: (id, responses) => resume(id, responses) },
			subscribe,
			...shared,
			onInterrupt: (interrupts) => onInterrupt?.(interrupts.map((i) => i.id)),
		});
		chat = { ...created, resume: (interruptId) => created.respondToInterrupt([{ interruptId, approved: true }]) };
	}

	return {
		chat,
		calls,
		subscriptions,
		/** Settle the oldest pending call of that name, then let the chat act on it. */
		async resolve(name: string, value?: unknown) {
			await flush();
			const pending = calls.find((c) => c.name === name && !c.settled);
			assert.ok(pending, `a ${name} call is pending, got: ${calls.map((c) => `${c.name}(${c.settled})`)}`);
			pending.resolve(value);
			await flush();
		},
		/** Settle what a send needs before it is made, and leave it pending. */
		async reachBackend() {
			for (const name of ['createConversation', 'subscribe', 'established']) {
				await flush();
				calls.find((c) => c.name === name && !c.settled)?.resolve();
			}
			await flush();
		},
		/** Settle everything a send needs. The backend accepts the turn, and the app returns `result`. */
		async accept(result?: unknown) {
			await this.reachBackend();
			for (const c of calls) if ((c.name === 'send' || c.name === 'resume') && !c.settled) c.resolve(result);
			await flush();
		},
		/** The subscription the chat opened last. */
		live(): Subscription {
			const last = subscriptions[subscriptions.length - 1];
			assert.ok(last, 'a subscription was opened');
			return last;
		},
	};
}

const shown = (chat: Chat) => chat.getMessages().map((m) => `${m.role}: ${m.content}`);
const user = (content: string) => ({ role: 'user', content });
const assistant = (content: string) => ({ role: 'assistant', content });

for (const surface of surfaces) {
	describe(`${surface}: loadConversation() while something is in flight`, () => {
		/** A chat that shows conversation A, whose load is finished. */
		async function openA(callbacks: Callbacks = {}) {
			const h = harness(surface, callbacks);
			void h.chat.loadConversation('A');
			await load(h, [user('Q-A'), assistant('A-A')]);
			return h;
		}
		async function load(h: ReturnType<typeof harness>, history: unknown[]) {
			if (surface === 'useChat') {
				await h.resolve('subscribe');
				await h.resolve('established');
			}
			await h.resolve('getConversation', history);
			await h.resolve('getPendingInterrupts');
		}

		test('until the history arrives, the previous messages stay and loading is false', async () => {
			const events: string[] = [];
			const h = await openA({
				onMessagesChange: () => events.push('messages'),
				onLoadingChange: (l) => events.push(`loading=${l}`),
			});
			events.length = 0;

			const loading = h.chat.loadConversation('B');
			await flush();
			assert.equal(h.chat.getConversationId(), 'B', 'the id changes at once');
			assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A']);
			assert.equal(h.chat.isLoading(), false);
			assert.deepEqual(events, []);

			await load(h, [user('Q-B')]);
			await loading;
			assert.deepEqual(shown(h.chat), ['user: Q-B']);
			assert.deepEqual(events, ['messages']);
			h.chat.destroy();
		});

		test('a failed load keeps the previous messages, and the next one can succeed', async () => {
			const h = await openA();
			const failing = assert.rejects(h.chat.loadConversation('B'), /no history/);
			if (surface === 'useChat') {
				await h.resolve('subscribe');
				await h.resolve('established');
			}
			h.calls.find((c) => c.name === 'getConversation' && !c.settled)?.reject(new Error('no history'));
			await failing;
			assert.equal(h.chat.getConversationId(), 'B');
			assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A']);

			void h.chat.loadConversation('B');
			await load(h, [user('Q-B')]);
			assert.deepEqual(shown(h.chat), ['user: Q-B']);
			h.chat.destroy();
		});

		test('opening another conversation abandons the turn: loading clears once and its late output is dropped', async () => {
			const seen: string[] = [];
			const h = await openA({
				onLoadingChange: (l) => seen.push(`loading=${l}`),
				onChunk: (c) => seen.push(c.type),
				onError: (e) => seen.push(e),
				onInterrupt: (ids) => seen.push(...ids),
			});
			void h.chat.sendMessage('Q2');
			await h.accept();
			const turnOfA = h.live();
			turnOfA.push({ type: 'text-delta', text: 'partial' });
			await flush();

			const loading = h.chat.loadConversation('B');
			assert.equal(h.chat.isLoading(), false);
			assert.equal(turnOfA.open, false, 'its subscription is closed at once');
			turnOfA.push({ type: 'text-delta', text: 'late' });
			turnOfA.push({ type: 'interrupt', interrupts: [{ id: 'int-A', name: 'approve:x' }] });
			await load(h, [user('Q-B')]);
			await loading;

			assert.deepEqual(seen, ['loading=true', 'text-delta', 'loading=false']);
			assert.deepEqual(shown(h.chat), ['user: Q-B']);
			h.chat.destroy();
		});

		test('reloading the open conversation leaves its turn running and in view', async () => {
			const seen: string[] = [];
			const h = await openA({ onLoadingChange: (l) => seen.push(`loading=${l}`) });
			void h.chat.sendMessage('Q2');
			await h.accept();
			h.live().push({ type: 'text-delta', text: 'par' });
			await flush();

			const reloading = h.chat.loadConversation('A');
			assert.equal(h.chat.isLoading(), true, 'the turn is still running');
			// The turn's user row is saved, its answer is not.
			await load(h, [user('Q-A'), assistant('A-A'), user('Q2')]);
			await reloading;
			assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A', 'user: Q2', 'assistant: par']);

			h.live().push({ type: 'text-delta', text: 'tial' });
			await flush();
			assert.equal(shown(h.chat).at(-1), 'assistant: partial');
			h.live().push({ type: 'done' });
			await flush();
			assert.equal(h.chat.isLoading(), false);
			assert.deepEqual(seen, ['loading=true', 'loading=false']);
			h.chat.destroy();
		});

		test('a reload that is behind the turn does not remove its message', async () => {
			const h = await openA();
			void h.chat.sendMessage('Q2');
			await h.accept();
			void h.chat.loadConversation('A');
			await load(h, [user('Q-A'), assistant('A-A')]); // the user row is not visible yet
			assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A', 'user: Q2', 'assistant: ']);
			h.chat.destroy();
		});

		test('a reload that already has the answer does not show it twice', async () => {
			const h = await openA();
			void h.chat.sendMessage('Q2');
			await h.accept();
			h.live().push({ type: 'text-delta', text: 'par' });
			await flush();
			void h.chat.loadConversation('A');
			const saved = [user('Q-A'), assistant('A-A'), user('Q2'), assistant('partial')];
			await load(h, saved);
			h.live().push({ type: 'text-delta', text: 'tial' });
			h.live().push({ type: 'done', text: 'partial' });
			await flush();
			assert.deepEqual(
				shown(h.chat),
				saved.map((m) => `${m.role}: ${m.content}`),
			);
			assert.equal(h.chat.isLoading(), false);
			h.chat.destroy();
		});

		const byTurn = { dispatchId: 'now' };
		const savedQ2 = { ...user('Q2'), ...byTurn };
		/** A chat on A whose turn Q2 is running, and a reload of A whose requests are pending. */
		async function reloadDuringTurn(callbacks: Callbacks = {}) {
			const h = await openA(callbacks);
			void h.chat.sendMessage('Q2');
			await h.accept(byTurn);
			void h.chat.loadConversation('A').catch(() => {});
			await flush();
			return h;
		}

		test('a turn that ends while a reload reads an older history stays in view', async () => {
			for (const history of [
				[user('Q-A'), assistant('A-A')],
				[user('Q-A'), assistant('A-A'), savedQ2],
			]) {
				const h = await reloadDuringTurn();
				if (surface === 'useChat') {
					await h.resolve('subscribe');
					await h.resolve('established');
				}
				h.live().push({ type: 'done', text: 'A2', ...byTurn });
				await flush();
				await h.resolve('getConversation', history);
				assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A', 'user: Q2', 'assistant: A2']);
				assert.equal(h.chat.isLoading(), false);
				h.chat.destroy();
			}
		});

		test('a reload ends the turn when its final chunk was missed', async () => {
			const errors: string[] = [];
			for (const row of [assistant('A2'), { ...assistant(''), metadata: { error: 'boom' } }]) {
				const h = await reloadDuringTurn({ onError: (e) => errors.push(e) });
				await load(h, [user('Q-A'), assistant('A-A'), savedQ2, { ...row, ...byTurn }]);
				assert.equal(h.chat.isLoading(), false);
				assert.equal(shown(h.chat).at(-1), `assistant: ${row.content}`);
				void h.chat.sendMessage('Q3');
				await flush();
				assert.equal(h.chat.isLoading(), true, 'the next message is accepted');
				h.chat.destroy();
			}
			assert.deepEqual(errors, ['boom']);
		});

		test('a reload pauses the turn when its interrupt was missed', async () => {
			const asked: string[] = [];
			const h = await reloadDuringTurn({ onInterrupt: (ids) => asked.push(...ids) });
			if (surface === 'useChat') {
				await h.resolve('subscribe');
				await h.resolve('established');
			}
			const interrupts = [{ id: 'i1', name: 'approve:x' }];
			const pause = { role: 'interrupt', content: '', metadata: { interrupts }, ...byTurn };
			await h.resolve('getConversation', [user('Q-A'), assistant('A-A'), savedQ2, pause]);
			await h.resolve('getPendingInterrupts', interrupts);
			assert.deepEqual(asked, ['i1']);
			assert.equal(h.chat.isLoading(), false);
			void h.chat.resume('i1');
			await h.accept();
			assert.equal(h.chat.isLoading(), true, 'the decision is accepted');
			h.chat.destroy();
		});

		if (surface === 'useChat') {
			test('a turn whose subscription a failed reload closed does not load forever', async (t) => {
				t.mock.timers.enable({ apis: ['setTimeout'] });
				const h = await reloadDuringTurn();
				h.calls.find((c) => c.name === 'subscribe' && !c.settled)?.reject(new Error('offline'));
				await flush();
				assert.equal(h.chat.isLoading(), true);
				t.mock.timers.tick(660_000);
				assert.equal(h.chat.isLoading(), false);
				h.chat.destroy();
			});
		}

		test('a message sent before the history arrives is kept, without the previous conversation', async () => {
			const rendered: string[][] = [];
			const h = await openA({
				onMessagesChange: (messages) => rendered.push(messages.map((m) => `${m.role}: ${m.content}`)),
			});
			rendered.length = 0;
			void h.chat.loadConversation('B');
			void h.chat.sendMessage('Q2');
			await h.accept();
			assert.deepEqual(rendered[0], ['user: Q2', 'assistant: '], "no message of A is shown in B's list");
			await h.resolve('getConversation', [user('Q-B'), assistant('A-B')]);
			assert.deepEqual(shown(h.chat), ['user: Q-B', 'assistant: A-B', 'user: Q2', 'assistant: ']);
			h.live().push({ type: 'text-delta', text: 'answer' });
			h.live().push({ type: 'done' });
			await flush();
			assert.deepEqual(shown(h.chat), ['user: Q-B', 'assistant: A-B', 'user: Q2', 'assistant: answer']);
			h.chat.destroy();
		});

		test('a message sent and answered before the history arrives is kept', async () => {
			const h = await openA();
			void h.chat.loadConversation('B');
			void h.chat.sendMessage('Q2');
			await h.accept();
			h.live().push({ type: 'done', text: 'answer' });
			await flush();
			await h.resolve('getConversation', [user('Q-B'), assistant('A-B')]);
			assert.deepEqual(shown(h.chat), ['user: Q-B', 'assistant: A-B', 'user: Q2', 'assistant: answer']);
			h.chat.destroy();
		});
	});

	describe(`${surface}: a turn owns its state`, () => {
		test('a second message sent in the same call stack is dropped', async () => {
			const h = harness(surface);
			void h.chat.sendMessage('Q');
			await h.accept();
			h.live().push({ type: 'done', text: 'A' });
			await flush();
			void h.chat.sendMessage('Q2');
			assert.equal(h.chat.isLoading(), true);
			void h.chat.sendMessage('Q3');
			await h.accept();
			assert.deepEqual(shown(h.chat), ['user: Q', 'assistant: A', 'user: Q2', 'assistant: ']);
			assert.equal(h.calls.filter((c) => c.name === 'send').length, 2);
			h.chat.destroy();
		});

		test('a resume sent from onInterrupt keeps loading while the paused turn finishes', async () => {
			const loading: boolean[] = [];
			const h = harness(surface, {
				onLoadingChange: (l) => loading.push(l),
				onInterrupt: ([id]) => void h.chat.resume(id),
			});
			void h.chat.sendMessage('Q');
			await h.accept();
			h.live().push({ type: 'interrupt', interrupts: [{ id: 'i1', name: 'approve:x' }] });
			await h.accept();
			assert.deepEqual(loading, [true, false, true]);
			assert.equal(h.chat.isLoading(), true);
			h.live().push({ type: 'done', text: 'approved' });
			await flush();
			assert.deepEqual(loading, [true, false, true, false]);
			assert.equal(shown(h.chat).at(-1), 'assistant: approved');
			h.chat.destroy();
		});

		test("a turn's error is reported once even when its loading callback already sent the next message", async () => {
			const errors: string[] = [];
			let resend = true;
			const h = harness(surface, {
				onLoadingChange: (l) => {
					if (l || !resend) return;
					resend = false;
					void h.chat.sendMessage('again');
				},
				onError: (e) => errors.push(e),
			});
			void h.chat.sendMessage('Q');
			await h.accept();
			h.live().push({ type: 'error', error: 'first' });
			await h.accept();
			assert.equal(h.chat.isLoading(), true, 'the second turn runs');
			h.live().push({ type: 'error', error: 'second' });
			await flush();
			assert.deepEqual(errors, ['first', 'second']);
			h.chat.destroy();
		});

		test('destroy() from a callback stops everything after it', async () => {
			const seen: string[] = [];
			const h = harness(surface, {
				onChunk: () => h.chat.destroy(),
				onMessagesChange: () => seen.push('messages'),
				onLoadingChange: () => seen.push('loading'),
				onError: () => seen.push('error'),
			});
			void h.chat.sendMessage('Q');
			await h.accept();
			seen.length = 0;
			h.live().push({ type: 'error', error: 'boom' });
			await flush();
			assert.deepEqual(seen, []);
			assert.equal(h.live().open, false);
		});

		test('destroy() from the callback of a load stops the load before its next request', async () => {
			const h = harness(surface, { onMessagesChange: () => h.chat.destroy() });
			const loading = h.chat.loadConversation('A');
			await h.reachBackend();
			await h.resolve('getConversation', [user('Q')]);
			await loading;
			assert.ok(!h.calls.some((c) => c.name === 'getPendingInterrupts'));
		});

		test('a destroyed chat calls neither the app nor the backend', async () => {
			let callbacks = 0;
			const count = () => void callbacks++;
			const h = harness(surface, { onMessagesChange: count, onLoadingChange: count });
			h.chat.destroy();
			await h.chat.sendMessage('Q');
			await h.chat.loadConversation('A');
			h.chat.newConversation?.();
			assert.equal(callbacks, 0);
			assert.deepEqual(h.calls, []);
		});
	});
}

describe('useChat: the subscription outlives a turn', () => {
	test('a send that waits for the subscription survives a reload that replaces it', async () => {
		const h = harness('useChat');
		void h.chat.loadConversation('A');
		const sent = h.chat.sendMessage('Q');
		void h.chat.loadConversation('A');
		await h.resolve('subscribe'); // the first load's, already replaced
		assert.equal(h.live().open, false);
		await h.resolve('subscribe');
		for (const c of h.calls.filter((c) => c.name === 'established')) c.resolve();
		await h.resolve('send');
		await sent;
		assert.equal(h.subscriptions.filter((s) => s.open).length, 1);
		assert.equal(h.chat.isLoading(), true);
		h.chat.destroy();
	});

	test('two first messages sent at once share one conversation and one subscription', async () => {
		const h = harness('useChat');
		void h.chat.sendMessage('Q1');
		void h.chat.sendMessage('Q2');
		await h.resolve('createConversation', 'c1');
		await h.resolve('createConversation', 'c2');
		await h.accept();
		assert.equal(h.chat.getConversationId(), 'c1');
		assert.deepEqual(
			h.calls.filter((c) => c.name === 'send').map((c) => c.id),
			['c1', 'c1'],
		);
		assert.deepEqual(
			h.subscriptions.map((s) => s.channelId),
			['c1'],
		);
		h.chat.destroy();
	});
});

// ── Whose chunk, whose row ───────────────────────────────────────────────────

const FAILSAFE_MS = 660_001;
/** What a turn of that id publishes. */
const by = (dispatchId: string, resumedInterruptIds: string[] = []) => ({
	delta: (text: string): AgentStreamChunk => ({ type: 'text-delta', text, dispatchId, resumedInterruptIds }),
	done: (text?: string): AgentStreamChunk => ({ type: 'done', text, dispatchId, resumedInterruptIds }),
	error: (error: string): AgentStreamChunk => ({ type: 'error', error, dispatchId, resumedInterruptIds }),
	pause: (...ids: string[]): AgentStreamChunk => ({
		type: 'interrupt',
		interrupts: ids.map((id) => ({ id, name: `approve:${id}` })),
		dispatchId,
		resumedInterruptIds,
	}),
	row: (role: string, content = '', metadata?: unknown): HistoryRow => ({
		role,
		content,
		metadata,
		dispatchId,
		resumedInterruptIds,
	}),
});

for (const surface of surfaces) {
	describe(`${surface}: chunks of other turns on the same channel`, () => {
		/** A chat with every callback but onMessagesChange recorded, and its turn sent but not accepted. */
		async function sending() {
			const seen: string[] = [];
			const h = harness(surface, {
				onLoadingChange: (l) => seen.push(`loading=${l}`),
				onChunk: (c) => seen.push(`${c.type}${c.text ? `:${c.text}` : ''}`),
				onError: (e) => seen.push(`error=${e}`),
				onInterrupt: (ids) => seen.push(`interrupt=${ids}`),
			});
			void h.chat.sendMessage('Q');
			await h.reachBackend();
			return { ...h, seen, push: (...chunks: AgentStreamChunk[]) => pushAll(h.live(), chunks) };
		}
		async function pushAll(subscription: Subscription, chunks: AgentStreamChunk[]) {
			for (const chunk of chunks) subscription.push(chunk);
			await flush();
		}
		const old = by('old');
		const now = by('now');

		for (const [name, final] of [
			['done', old.done('old answer')],
			['error', old.error('old failure')],
			['interrupt', old.pause('old-int')],
		] as const) {
			test(`an earlier turn's ${name} that arrives before the send returns is not this turn's`, async () => {
				const h = await sending();
				await h.push(old.delta('old '), final);
				await h.accept({ channelId: 'conv-new', dispatchId: 'now' });
				assert.equal(h.chat.isLoading(), true);
				await h.push(now.delta('new '), now.delta('answer'), now.done());
				assert.deepEqual(h.seen, [
					'loading=true',
					'text-delta:new ',
					'text-delta:answer',
					'done',
					'loading=false',
				]);
				assert.deepEqual(shown(h.chat), ['user: Q', 'assistant: new answer']);
				h.chat.destroy();
			});
		}

		test('a turn that ends before its send returns loses nothing', async () => {
			const h = await sending();
			await h.push(now.delta('a'), now.delta('b'), now.delta('c'), now.done('abc'));
			await h.accept({ dispatchId: 'now' });
			assert.deepEqual(h.seen, [
				'loading=true',
				'text-delta:a',
				'text-delta:b',
				'text-delta:c',
				'done:abc',
				'loading=false',
			]);
			assert.deepEqual(shown(h.chat), ['user: Q', 'assistant: abc']);
			h.chat.destroy();
		});

		test("an earlier turn's done in the middle of this one does not end it", async () => {
			const h = await sending();
			await h.accept({ dispatchId: 'now' });
			await h.push(now.delta('new '), old.done('old answer'));
			assert.equal(h.chat.isLoading(), true);
			await h.push(now.delta('answer'), now.done());
			assert.deepEqual(shown(h.chat), ['user: Q', 'assistant: new answer']);
			assert.deepEqual(
				h.seen.filter((e) => e.startsWith('loading')),
				['loading=true', 'loading=false'],
			);
			h.chat.destroy();
		});

		test("another turn's chunk does not restart the failsafe", async (t) => {
			t.mock.timers.enable({ apis: ['setTimeout'] });
			const h = await sending();
			await h.accept({ dispatchId: 'now' });
			h.live().disconnect('error');
			t.mock.timers.tick(FAILSAFE_MS - 10);
			await h.push(old.delta('old'));
			t.mock.timers.tick(10);
			assert.equal(h.chat.isLoading(), false);
			h.chat.destroy();
		});

		test('an app that returns no id, or a runtime that sets none, keeps the previous behaviour', async () => {
			for (const [result, tag] of [
				[undefined, by('now')],
				[{ dispatchId: 'now' }, null],
				[undefined, null],
				[null, null],
				[{ ok: true, dispatchId: 7 }, null],
			] as const) {
				const h = await sending();
				await h.push(tag ? tag.delta('ear') : { type: 'text-delta', text: 'ear' });
				await h.accept(result);
				await h.push(tag ? tag.delta('ly') : { type: 'text-delta', text: 'ly' });
				await h.push(tag ? tag.done() : { type: 'done' });
				assert.deepEqual(shown(h.chat), ['user: Q', 'assistant: early'], JSON.stringify(result));
				assert.equal(h.chat.isLoading(), false);
				h.chat.destroy();
			}
		});

		test('an app that returns no id still tells the turns it saw end', async () => {
			const h = await sending();
			await h.accept();
			await h.push(by('first').done('A1'));
			void h.chat.sendMessage('Q2');
			await h.accept();
			await h.push(by('first').delta('late'), by('first').done('late'), by('second').done('A2'));
			assert.deepEqual(shown(h.chat), ['user: Q', 'assistant: A1', 'user: Q2', 'assistant: A2']);
			h.chat.destroy();
		});

		const leave = [
			['destroy()', (chat: Chat) => chat.destroy()],
			['loadConversation()', (chat: Chat) => void chat.loadConversation('B')],
			...(surface === 'createChat'
				? [['newConversation()', (chat: Chat) => chat.newConversation?.()] as const]
				: []),
		] as const;
		for (const [name, abandon] of leave) {
			test(`${name} while chunks are held lets none of them out`, async () => {
				const h = await sending();
				await h.push(now.delta('held'), now.done('held'));
				abandon(h.chat);
				h.seen.length = 0;
				await h.accept({ dispatchId: 'now' });
				assert.deepEqual(h.seen, []);
				assert.ok(!shown(h.chat).join().includes('held'));
				h.chat.destroy();
			});
		}

		test('a rejected send drops the chunks that were held, and nothing hangs', async () => {
			const h = await sending();
			await h.push(now.delta('held'), now.done('held'));
			h.calls.find((c) => c.name === 'send')?.reject(new Error('504'));
			await flush();
			assert.deepEqual(h.seen, ['loading=true', 'loading=false', 'error=504']);
			assert.deepEqual(shown(h.chat), ['user: Q']);
			if (surface === 'createChat') assert.equal(h.live().open, false, "the turn's stream is closed");
			void h.chat.sendMessage('Q2');
			await h.accept({ dispatchId: 'retry' });
			await h.push(by('retry').done('A2'));
			assert.deepEqual(shown(h.chat), ['user: Q', 'user: Q2', 'assistant: A2']);
			h.chat.destroy();
		});

		/** A chat paused by turn `first` on the given interrupts, and resumed. The app's resume returns nothing. */
		async function resumed(answer = 'i1', pausedOn = [answer]) {
			const h = await sending();
			await h.accept({ dispatchId: 'first' });
			await h.push(by('first').pause(...pausedOn));
			void h.chat.resume(answer);
			await h.accept();
			h.seen.length = 0;
			return h;
		}

		test("a resumed turn is told from the paused turn's late interrupt and from an older turn never seen", async () => {
			const h = await resumed();
			await h.push(by('first').pause('i1'), old.delta('old '), old.done('old answer'));
			assert.deepEqual(h.seen, []);
			assert.equal(h.chat.isLoading(), true);
			const own = by('second', ['i1']);
			await h.push(own.delta('approved'), old.done('old answer'), own.done());
			assert.deepEqual(h.seen, ['text-delta:approved', 'done', 'loading=false']);
			assert.equal(shown(h.chat).at(-1), 'assistant: approved');
			h.chat.destroy();
		});

		test('an older resume that answered an interrupt with the same id is not the current one', async () => {
			const h = await resumed();
			await h.push(by('second', ['i1']).pause('i1')); // the provider repeated the tool-call id
			void h.chat.resume('i1');
			await h.accept();
			await h.push(by('second', ['i1']).done('older'), by('third', ['i1']).done('newer'));
			assert.equal(shown(h.chat).at(-1), 'assistant: newer');
			h.chat.destroy();
		});

		test('answering one of two interrupts, then the other, are two turns', async () => {
			const h = await resumed('a', ['a', 'b']);
			await h.push(by('second', ['a']).pause('b'));
			assert.deepEqual(h.seen, ['interrupt', 'loading=false', 'interrupt=b']);
			void h.chat.resume('b');
			await h.accept();
			await h.push(by('second', ['a']).pause('b'), by('third', ['b']).done('both'));
			assert.equal(shown(h.chat).at(-1), 'assistant: both');
			assert.equal(h.chat.isLoading(), false);
			h.chat.destroy();
		});

		test('a resumed turn that fails before anything else ends on its error', async () => {
			const h = await resumed();
			await h.push(by('second', ['i1']).error('no session'));
			assert.deepEqual(h.seen, ['error', 'loading=false', 'error=no session']);
			h.chat.destroy();
		});

		test('a resumed turn on a runtime that puts an id on final chunks only ends on its final chunk', async () => {
			const interrupts = [{ id: 'i2', name: 'approve:x' }];
			for (const [final, seen] of [
				[{ type: 'done' }, ['done', 'loading=false']],
				[{ type: 'error', error: 'boom' }, ['error', 'loading=false', 'error=boom']],
				[{ type: 'interrupt', interrupts }, ['interrupt', 'loading=false', 'interrupt=i2']],
			] as const) {
				const h = await resumed();
				await h.push({ type: 'text-delta', text: 'answer' }, {
					...final,
					dispatchId: 'second',
				} as AgentStreamChunk);
				assert.deepEqual(h.seen, ['text-delta:answer', ...seen]);
				h.chat.destroy();
			}
		});

		test('a resume that was rejected but ran, then a retry: the first of the two that is seen ends it', async () => {
			const h = await sending();
			await h.accept({ dispatchId: 'first' });
			await h.push(by('first').pause('i1'));
			void h.chat.resume('i1');
			await h.reachBackend();
			h.calls.find((c) => c.name === 'resume')?.reject(new Error('504'));
			await flush();
			void h.chat.resume('i1');
			await h.accept();
			await h.push(by('ran', ['i1']).done('from the first'), by('retry', ['i1']).done('from the retry'));
			assert.equal(shown(h.chat).at(-1), 'assistant: from the first');
			assert.equal(h.chat.isLoading(), false);
			h.chat.destroy();
		});

		test('a resumed turn that is never recognized ends on the failsafe', async (t) => {
			t.mock.timers.enable({ apis: ['setTimeout'] });
			const h = await resumed();
			await h.push(by('second', ['changed-by-the-app']).done('answer'));
			assert.equal(h.chat.isLoading(), true);
			t.mock.timers.tick(FAILSAFE_MS);
			assert.equal(h.chat.isLoading(), false);
			assert.match(h.seen.at(-1) ?? '', /^error=Timed out/);
			h.chat.destroy();
		});
	});

	describe(`${surface}: a reconnect decides by the turn's own rows`, () => {
		type Harness = ReturnType<typeof harness> & { errors: string[]; interrupts: string[] };
		/** A chat whose turns `ids` were sent in order; all but the last have ended with their answer. */
		async function afterTurns(...ids: string[]): Promise<Harness> {
			const errors: string[] = [];
			const interrupts: string[] = [];
			const h = harness(surface, { onError: (e) => errors.push(e), onInterrupt: (i) => interrupts.push(...i) });
			for (const id of ids) {
				void h.chat.sendMessage(`Q-${id}`);
				await h.accept({ dispatchId: id });
				if (id !== ids.at(-1)) h.live().push(by(id).done(`A-${id}`));
				await flush();
			}
			return { ...h, errors, interrupts };
		}
		const rowsOf = (...ids: string[]) =>
			ids.flatMap((id) => [by(id).row('user', `Q-${id}`), by(id).row('assistant', `A-${id}`)]);
		async function reconnect(h: Harness, history: HistoryRow[], pending: unknown[] = []) {
			h.live().reconnect();
			await h.resolve('getConversation', history);
			await h.resolve('getPendingInterrupts', pending);
		}

		test('a read two turns behind does not end the turn', async () => {
			const h = await afterTurns('t1', 't2', 't3');
			await reconnect(h, rowsOf('t1'));
			assert.equal(h.chat.isLoading(), true);
			assert.equal(shown(h.chat).at(-1), 'assistant: ');
			await reconnect(h, rowsOf('t1', 't2', 't3'));
			assert.equal(h.chat.isLoading(), false);
			assert.equal(shown(h.chat).at(-1), 'assistant: A-t3');
			h.chat.destroy();
		});

		test('the answer of a turn that ended on the failsafe is not taken for the next one', async (t) => {
			t.mock.timers.enable({ apis: ['setTimeout'] });
			const h = await afterTurns('t1');
			h.live().push(by('t1').delta('A')); // saved as "A-t1", which this client never sees whole
			await flush();
			h.live().disconnect('error');
			t.mock.timers.tick(FAILSAFE_MS);
			void h.chat.sendMessage('Q-t2');
			await h.accept({ dispatchId: 't2' });
			await reconnect(h, rowsOf('t1'));
			assert.equal(h.chat.isLoading(), true);
			assert.equal(shown(h.chat).at(-1), 'assistant: ');
			h.chat.destroy();
		});

		test('a turn that failed after a failed turn is reported at once, and not before it failed', async () => {
			const h = await afterTurns('t1');
			h.live().push(by('t1').error('first'));
			await flush();
			void h.chat.sendMessage('Q-t2');
			await h.accept({ dispatchId: 't2' });
			const behind = [by('t1').row('user', 'Q-t1'), by('t1').row('assistant', '', { error: 'first' })];
			await reconnect(h, behind);
			assert.equal(h.chat.isLoading(), true);
			await reconnect(h, [
				...behind,
				by('t2').row('user', 'Q-t2'),
				by('t2').row('assistant', '', { error: 'second' }),
			]);
			assert.equal(h.chat.isLoading(), false);
			assert.deepEqual(h.errors, ['first', 'second']);
			h.chat.destroy();
		});

		test('an answer is found when another turn follows it, or when it is empty', async () => {
			const h = await afterTurns('t1');
			await reconnect(h, [...rowsOf('t1'), by('elsewhere').row('user', 'Q')]);
			assert.equal(h.chat.isLoading(), false);
			assert.equal(shown(h.chat).at(-1), 'assistant: A-t1');
			void h.chat.sendMessage('Q-t2');
			await h.accept({ dispatchId: 't2' });
			await reconnect(h, [...rowsOf('t1'), by('t2').row('user', 'Q-t2'), by('t2').row('assistant')]);
			assert.equal(h.chat.isLoading(), false);
			h.chat.destroy();
		});

		test('while the send is pending, the read waits for the id', async () => {
			const h = await afterTurns('t1', 't2');
			h.live().push(by('t2').done('A-t2'));
			await flush();
			void h.chat.sendMessage('Q-t3');
			await h.reachBackend();
			h.live().reconnect();
			await flush();
			assert.equal(h.calls.filter((c) => c.name === 'getConversation').length, 0);
			await h.accept({ dispatchId: 't3' });
			await h.resolve('getConversation', rowsOf('t1', 't2'));
			assert.equal(h.chat.isLoading(), true, 'the read is behind');
			h.chat.destroy();
		});

		test('a send that never returns after a reconnect ends on the failsafe', async (t) => {
			t.mock.timers.enable({ apis: ['setTimeout'] });
			const h = await afterTurns('t1');
			h.live().push(by('t1').done('A-t1'));
			await flush();
			void h.chat.sendMessage('Q-t2');
			await h.reachBackend();
			h.live().reconnect();
			t.mock.timers.tick(FAILSAFE_MS);
			assert.equal(h.chat.isLoading(), false);
			assert.match(h.errors[0], /Timed out/);
			h.chat.destroy();
		});

		test('rows saved before ids existed are read as before', async () => {
			const h = await afterTurns('t1');
			await reconnect(h, [user('Q-t1'), assistant('A-t1')]);
			assert.equal(h.chat.isLoading(), false);
			assert.equal(shown(h.chat).at(-1), 'assistant: A-t1');
			h.chat.destroy();
		});

		/** Turn `t1` paused on `i1`, and was resumed by an app method that returns nothing. */
		async function resumedAfterPause() {
			const h = await afterTurns('t1');
			h.live().push(by('t1').pause('i1'));
			await flush();
			void h.chat.resume('i1');
			await h.accept();
			h.interrupts.length = 0;
			return h;
		}
		const paused = (id: string, answers?: string[]) =>
			by(id, answers).row('interrupt', '', { interrupts: [{ id: 'i1', name: 'approve:i1' }] });
		const approval: HistoryRow = { role: 'approval', content: 'yes', metadata: { interruptId: 'i1' } };

		test('a resumed turn is recognized by the interrupts it answers', async () => {
			const h = await resumedAfterPause();
			const before = [by('t1').row('user', 'Q-t1'), paused('t1')];
			// The approval is not visible yet, so the read still lists the interrupt as pending.
			await reconnect(h, before, [{ id: 'i1', name: 'approve:i1' }]);
			assert.equal(h.chat.isLoading(), true);
			assert.deepEqual(h.interrupts, [], 'the user is not asked again');
			await reconnect(h, [...before, approval, by('t2', ['i1']).row('assistant', 'approved')]);
			assert.equal(h.chat.isLoading(), false);
			assert.equal(shown(h.chat).at(-1), 'assistant: approved');
			h.chat.destroy();
		});

		test('a second pause with a repeated interrupt id is not answered by the rows of the first resume', async () => {
			const h = await resumedAfterPause();
			h.live().push(by('t2', ['i1']).done('older'));
			await flush();
			void h.chat.sendMessage('Q-t3');
			await h.accept({ dispatchId: 't3' });
			h.live().push(by('t3').pause('i1'));
			await flush();
			void h.chat.resume('i1');
			await h.accept();
			const behind = [paused('t1'), approval, by('t2', ['i1']).row('assistant', 'older')];
			await reconnect(h, behind);
			assert.equal(h.chat.isLoading(), true);
			await reconnect(h, [...behind, paused('t3'), approval, by('t4', ['i1']).row('assistant', 'newer')]);
			assert.equal(h.chat.isLoading(), false);
			assert.equal(shown(h.chat).at(-1), 'assistant: newer');
			h.chat.destroy();
		});

		test('a pause found by loadConversation() is resumed and recognized the same way', async () => {
			const h = harness(surface);
			void h.chat.loadConversation('A');
			await h.reachBackend();
			const before = [by('t1').row('user', 'Q'), paused('t1')];
			await h.resolve('getConversation', before);
			await h.resolve('getPendingInterrupts', [{ id: 'i1', name: 'approve:i1' }]);
			void h.chat.resume('i1');
			await h.accept();
			h.live().push(by('t1').pause('i1')); // late
			h.live().reconnect();
			await h.resolve('getConversation', [...before, approval, by('t2', ['i1']).row('assistant', 'approved')]);
			assert.equal(shown(h.chat).at(-1), 'assistant: approved');
			assert.equal(h.chat.isLoading(), false);
			h.chat.destroy();
		});
	});
}

describe('useChat: what the shared subscription delivers besides the turn', () => {
	test('chunks without an id are shown while the send is pending', async () => {
		const h = harness('useChat');
		void h.chat.sendMessage('Q');
		await h.reachBackend();
		h.live().push({ type: 'text-delta', text: 'live' });
		assert.deepEqual(shown(h.chat), ['user: Q', 'assistant: live']);
		h.chat.destroy();
	});

	test('with no turn of its own, the chat follows a turn that was sent elsewhere', async () => {
		const chunks: (string | undefined)[] = [];
		const h = harness('useChat', { onChunk: (c) => chunks.push(c.dispatchId) });
		void h.chat.sendMessage('Q');
		await h.accept({ dispatchId: 'mine' });
		h.live().push(by('mine').done('A'));
		h.live().push(by('elsewhere').delta('x'));
		assert.deepEqual(chunks, ['mine', 'elsewhere']);
		assert.deepEqual(shown(h.chat), ['user: Q', 'assistant: A']);
		h.chat.destroy();
	});
});

// ── Random interleavings ─────────────────────────────────────────────────────

/** A small seeded generator (mulberry32), so a failing run can be replayed. */
function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * One random run: the app calls and the backend's answers in any order, each call resolved, rejected
 * or never settled. Every text and interrupt id names the conversation it belongs to (`A|...`), and
 * a sent message names the visit it was sent in, so what the app is shown can be checked.
 */
async function randomRun(surface: Surface, seed: number): Promise<string[]> {
	const random = seeded(seed);
	const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
	const problems: string[] = [];
	let destroyed = false;
	let created = 0;
	/** Counts the conversations opened: a message sent in one visit must not show in the next. */
	let visit = 0;

	const check = (callback: string, texts: string[]) => {
		if (destroyed) problems.push(`${callback} after destroy()`);
		const open = h.chat.getConversationId();
		for (const text of texts) {
			for (const [, owner] of text.matchAll(/([\w-]+)\|/g)) {
				if (owner === 'foreign') {
					// useChat follows the turns sent elsewhere, but only while it has none of its own.
					const mayFollow = surface === 'useChat' && callback !== 'onMessagesChange' && !h.chat.isLoading();
					if (!mayFollow) problems.push(`${callback}: "${text}" is another turn's`);
					continue;
				}
				const belongs = owner.startsWith('visit') ? owner === `visit${visit}` : owner === open;
				if (!belongs) problems.push(`${callback}: "${text}" shown in ${open} (visit ${visit})`);
			}
		}
	};
	const h = harness(surface, {
		onMessagesChange: (messages) =>
			check(
				'onMessagesChange',
				messages.map((m) => m.content),
			),
		onLoadingChange: () => check('onLoadingChange', []),
		onChunk: (chunk) => check('onChunk', [chunk.text ?? '']),
		onError: (message) => check('onError', [message]),
		onInterrupt: (ids) => check('onInterrupt', ids),
	});

	const turnId = (call: Call) => `turn-${h.calls.indexOf(call)}`;
	const settle = () => {
		const pending = h.calls.filter((c) => !c.settled);
		if (!pending.length) return;
		const call = pick(pending);
		const outcome = random();
		if (outcome < 0.2) return void call.reject(new Error(`${call.id ?? 'none'}| failed`.replace('none|', '')));
		if (outcome < 0.25) {
			call.settled = true; // never answered
			return;
		}
		if (call.name === 'createConversation') call.resolve(`new-${++created}`);
		else if (call.name === 'getConversation') call.resolve([user(`${call.id}|q`), assistant(`${call.id}|a`)]);
		else if (call.name === 'getPendingInterrupts')
			call.resolve(random() < 0.5 ? [{ id: `${call.id}|int`, name: 'approve:x' }] : []);
		else if (call.name === 'send') call.resolve({ dispatchId: turnId(call) });
		else call.resolve(); // a resume returns no id
	};
	/** The tag of the last turn sent on a channel, whether or not its send has returned. */
	const tagOf = (channelId: string) => {
		const call = h.calls.filter((c) => (c.name === 'send' || c.name === 'resume') && c.id === channelId).at(-1);
		return call && { dispatchId: turnId(call), resumedInterruptIds: call.answers ?? [] };
	};
	/** An event on any subscription ever opened: a closed one can still have some buffered. */
	const stream = () => {
		if (!h.subscriptions.length) return;
		const subscription = random() < 0.7 ? h.live() : pick(h.subscriptions);
		const own = `${subscription.channelId}|`;
		const event = random();
		// Some chunks are of another turn on the same channel, which may answer the same number of interrupts.
		const foreign = random() < 0.3;
		const owner = foreign ? 'foreign|' : own;
		const tag = foreign
			? { dispatchId: `foreign-${Math.floor(random() * 1e9)}`, resumedInterruptIds: [] }
			: tagOf(subscription.channelId);
		if (event < 0.5) subscription.push({ type: 'text-delta', text: `${owner}d `, ...tag });
		else if (event < 0.65) subscription.push({ type: 'done', text: `${owner}done`, ...tag });
		else if (event < 0.72) subscription.push({ type: 'error', error: `${owner}boom`, ...tag });
		else if (event < 0.82)
			subscription.push({ type: 'interrupt', interrupts: [{ id: `${owner}live`, name: 'approve:x' }], ...tag });
		else if (event < 0.9) subscription.disconnect('error');
		else subscription.reconnect();
	};
	const leave = (next: string | null) => {
		if (next === null || next !== h.chat.getConversationId()) visit++;
	};
	const act = () => {
		const action = random();
		if (action < 0.45) void h.chat.sendMessage(`visit${visit}|hi`).catch(() => {});
		else if (action < 0.6) void h.chat.resume(`${h.chat.getConversationId()}|int`).catch(() => {});
		else if (action < 0.85 || !h.chat.newConversation) {
			const id = pick(['A', 'B', 'C']);
			leave(id);
			void h.chat.loadConversation(id).catch(() => {});
		} else {
			leave(null);
			h.chat.newConversation();
			if (h.chat.isLoading()) problems.push('loading right after newConversation()');
		}
	};
	/** The number of open subscriptions, once those that arrived late had the chance to be closed. */
	const checkSubscriptions = async (allowed: number) => {
		await flush();
		const open = h.subscriptions.filter((s) => s.open).length;
		if (open > allowed) problems.push(`${open} open subscriptions, at most ${allowed} expected`);
	};

	const steps = 20 + Math.floor(random() * 40);
	for (let i = 0; i < steps; i++) {
		const kind = random();
		if (kind < 0.25) act();
		else if (kind < 0.75) settle();
		else stream();
		// Sometimes the next step comes a few microtasks later, sometimes in the same job.
		const gap = random();
		if (gap < 0.4) await checkSubscriptions(1);
		else for (let hops = Math.floor(gap * 8); hops > 0; hops--) await Promise.resolve();
	}
	h.chat.destroy();
	destroyed = true;
	for (let i = 0; i < 20; i++) {
		if (random() < 0.7) settle();
		else stream();
		if (random() < 0.5) await Promise.resolve();
	}
	for (const call of h.calls.filter((c) => !c.settled)) call.resolve();
	await checkSubscriptions(0);
	return problems;
}

for (const surface of surfaces) {
	test(`${surface}: any interleaving of calls and answers only shows the open conversation`, async (t) => {
		t.mock.method(console, 'warn', () => {}); // useChat logs each refused subscription
		for (let seed = 1; seed <= 400; seed++) {
			assert.deepEqual(await randomRun(surface, seed), [], `seed ${seed}`);
		}
	});
}

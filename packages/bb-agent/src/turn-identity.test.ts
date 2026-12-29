// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Which turn a chunk or a history row belongs to: the rules, what the agent writes for them, and
// createChat on a real (mock-layer) agent.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Scope } from '@aws-cdk-blocks/core';
import { z } from 'zod';
import type { AgentTurnPayload } from './agent.js';
import { type ChatController, type ChatTransport, createChat, realtimeTransport } from './index.chat.js';
import { Agent } from './index.mock.js';
import { attribute, type HistoryRow, identify, readOutcome, type SentTurn, type TurnTag } from './turn-identity.js';
import type { AgentConfig, AgentStreamChunk, AgentStreamResult } from './types.js';

const others: ReadonlySet<string> = new Set(['known']);

describe('attribute', () => {
	const message: SentTurn = { others };
	const resume: SentTurn = { others, answers: ['a', 'b'] };
	const cases: [string, SentTurn, TurnTag, 'own' | 'foreign' | 'unknown'][] = [
		['no id on the chunk', { ...message, dispatchId: 't' }, {}, 'unknown'],
		['no id on the chunk of a resume', resume, { resumedInterruptIds: ['a', 'b'] }, 'unknown'],
		['the same id', { ...message, dispatchId: 't' }, { dispatchId: 't' }, 'own'],
		['another id', { ...message, dispatchId: 't' }, { dispatchId: 'u' }, 'foreign'],
		['the same id, listed as known since', { others: new Set(['t']), dispatchId: 't' }, { dispatchId: 't' }, 'own'],
		['a message without id, a known turn', message, { dispatchId: 'known' }, 'foreign'],
		['a message without id, a new turn', message, { dispatchId: 'u' }, 'unknown'],
		['the same answers, in any order', resume, { dispatchId: 'u', resumedInterruptIds: ['b', 'a'] }, 'own'],
		['fewer answers', resume, { dispatchId: 'u', resumedInterruptIds: ['a'] }, 'foreign'],
		['more answers', resume, { dispatchId: 'u', resumedInterruptIds: ['a', 'b', 'c'] }, 'foreign'],
		[
			'a repeated answer is not another one',
			resume,
			{ dispatchId: 'u', resumedInterruptIds: ['a', 'a'] },
			'foreign',
		],
		['no answers', resume, { dispatchId: 'u', resumedInterruptIds: [] }, 'foreign'],
		['a runtime that does not say what a turn answers', resume, { dispatchId: 'u' }, 'unknown'],
		['the same answers, a known turn', resume, { dispatchId: 'known', resumedInterruptIds: ['a', 'b'] }, 'foreign'],
	];
	for (const [name, turn, tag, expected] of cases) test(name, () => assert.equal(attribute(turn, tag), expected));
});

const row = (role: string, dispatchId?: string, rest: Partial<HistoryRow> = {}): HistoryRow => ({
	role,
	content: '',
	dispatchId,
	...rest,
});

describe('identify', () => {
	const resume: SentTurn = { others: new Set(), answers: ['a'], pausedDispatchId: 'p2' };
	const older = [row('interrupt', 'p1'), row('assistant', 'r1', { resumedInterruptIds: ['a'] })];
	const newer = [row('interrupt', 'p2'), row('approval'), row('tool-call', 'r2', { resumedInterruptIds: ['a'] })];

	test("takes the rows after the pause, not an earlier resume's with the same answers", () => {
		assert.equal(identify(resume, [...older, ...newer]), 'r2');
	});
	test('a read without the row of the pause is behind', () => assert.equal(identify(resume, older), undefined));
	test('the pause without anything after it', () => {
		assert.equal(identify(resume, [...older, newer[0], newer[1]]), undefined);
	});
	test('a pause whose turn is not known is not guessed', () => {
		assert.equal(identify({ ...resume, pausedDispatchId: undefined }, [...older, ...newer]), undefined);
	});
	test('a message is not looked up', () => {
		assert.equal(identify({ others: new Set() }, [row('user', 'u')]), undefined);
	});
});

describe('readOutcome', () => {
	const shown = { messages: [], bubble: null, text: '', priorTurnMayHaveFailed: false };
	const turn: SentTurn = { others, dispatchId: 't' };
	const answer = (dispatchId?: string) => row('assistant', dispatchId, { content: 'answer' });

	test("only the turn's own rows end it", () => {
		assert.deepEqual(readOutcome(turn, [answer('t'), answer('u')], shown), { state: 'completed', text: 'answer' });
		assert.deepEqual(readOutcome(turn, [answer('u')], shown), { state: 'running' });
		assert.deepEqual(readOutcome(turn, [row('user', 't'), row('interrupt', 't')], shown), { state: 'running' });
	});
	test('its last assistant row counts', () => {
		const failed = row('assistant', 't', { metadata: { error: 'boom' } });
		assert.deepEqual(readOutcome(turn, [answer('t'), failed], shown), {
			state: 'failed',
			failure: { error: 'boom' },
		});
	});
	test('a last row without an id falls back to its content', () => {
		assert.equal(readOutcome(turn, [answer('u'), answer()], shown).state, 'completed');
		assert.equal(
			readOutcome({ others }, [answer('u')], shown).state,
			'completed',
			'and so does a turn without one',
		);
		assert.equal(readOutcome({ others }, [answer('known')], shown).state, 'running');
	});
	test('a resume that is not recognized only falls back when no row has an id', () => {
		const resume: SentTurn = { others, answers: ['a'] };
		assert.equal(readOutcome(resume, [row('user', 'known'), answer()], shown).state, 'running');
		assert.equal(readOutcome(resume, [row('user'), answer()], shown).state, 'completed');
	});
});

// ── What the agent writes ────────────────────────────────────────────────────

const userId = 'u';

/** An agent whose tool needs approval. `dispatch` replaces how it runs a turn. */
class TestAgent extends Agent {
	toolRuns = 0;
	dispatch?: (payload: AgentTurnPayload, run: () => Promise<void>) => Promise<void>;

	constructor(id: string, config: Partial<AgentConfig> = {}) {
		super(new Scope(`test-turn-identity-${id}`), 'a', {
			systemPrompt: 'test',
			model: { local: { provider: 'canned' } },
			tools: (tool) => ({
				getWeather: tool({
					description: 'weather',
					parameters: z.object({ city: z.string() }),
					needsApproval: true,
					handler: async () => {
						this.toolRuns++;
						return { temp: 22 };
					},
				}),
			}),
			...config,
		});
	}

	protected override async dispatchTurn(payload: AgentTurnPayload): Promise<void> {
		const run = () => super.dispatchTurn(payload);
		await (this.dispatch ? this.dispatch(payload, run) : run());
	}
}

/** Resolves once `ready` holds. The agent runs in this process, so it is a matter of a few ms. */
async function until(ready: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const giveUpAt = Date.now() + 10_000;
	while (!(await ready())) {
		if (Date.now() > giveUpAt) assert.fail(`timed out waiting for: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** Everything published on a channel of the agent. */
async function record(agent: Agent, channelId: string): Promise<AgentStreamChunk[]> {
	const chunks: AgentStreamChunk[] = [];
	const channel = await agent.getChannel(channelId, { userId });
	await channel.subscribe((chunk: AgentStreamChunk) => void chunks.push(chunk)).established;
	return chunks;
}

describe('what a turn writes', () => {
	test('every chunk and row names the turn, and the interrupts it answers; an approval row does not', async () => {
		const agent = new TestAgent('tags');
		const conversationId = await agent.createConversationId(userId);
		const chunks = await record(agent, conversationId);
		const { dispatchId } = await agent.stream('what is the weather?', { conversationId, userId });
		await until(() => chunks.some((c) => c.type === 'interrupt'), 'the pause');
		const answers = (await agent.getPendingInterrupts(conversationId, { userId })).map((i) => i.id);
		await agent.resume(
			conversationId,
			answers.map((interruptId) => ({ interruptId, approved: true })),
			{
				conversationId,
				userId,
			},
		);
		await until(() => chunks.some((c) => c.type === 'done'), 'the answer');

		const resumedId = chunks.at(-1)?.dispatchId;
		assert.ok(resumedId && resumedId !== dispatchId);
		const first = { dispatchId, resumedInterruptIds: [] };
		const second = { dispatchId: resumedId, resumedInterruptIds: answers };
		const tags = (list: readonly TurnTag[]) =>
			list.map((t) => ({ dispatchId: t.dispatchId, resumedInterruptIds: t.resumedInterruptIds }));
		const pausedAt = chunks.findIndex((c) => c.type === 'interrupt');
		assert.deepEqual(
			tags(chunks),
			chunks.map((_, i) => (i <= pausedAt ? first : second)),
		);
		const rows = await agent.getConversation(conversationId, { userId });
		assert.deepEqual(
			rows.map((r) => r.role),
			['user', 'interrupt', 'approval', 'tool-call', 'tool-result', 'assistant'],
		);
		assert.deepEqual(tags(rows), [
			first,
			first,
			{ dispatchId: undefined, resumedInterruptIds: undefined },
			second,
			second,
			second,
		]);
	});

	test('a turn that fails before it starts, resumed or not, tags its error chunk and row', async () => {
		// Setting both is refused when the turn builds its model agent, before the session is restored.
		const agent = new TestAgent('early-failure', {
			tools: (tool) => ({
				invalid: tool({
					description: 'd',
					parameters: z.object({}),
					needsApproval: true,
					interrupt: () => {},
					handler: async () => null,
				}),
			}),
		});
		const conversationId = await agent.createConversationId(userId);
		const chunks = await record(agent, conversationId);
		await agent.resume(conversationId, [{ interruptId: 'i1', approved: true }], { conversationId, userId });
		await until(() => chunks.length > 0, 'the error');
		assert.equal(chunks[0].type, 'error');
		assert.deepEqual(chunks[0].resumedInterruptIds, ['i1']);
		const last = (await agent.getConversation(conversationId, { userId })).at(-1);
		assert.equal(last?.role, 'assistant');
		assert.equal(last?.dispatchId, chunks[0].dispatchId);
		assert.deepEqual(last?.resumedInterruptIds, ['i1']);
	});

	test('a payload without a dispatch id leaves chunks and rows untagged', async () => {
		const agent = new TestAgent('older-caller');
		agent.dispatch = async ({ dispatchId: _older, ...payload }) => agent.invokeTurn(payload);
		const conversationId = await agent.createConversationId(userId);
		const chunks = await record(agent, conversationId);
		await agent.stream('hello', { conversationId, userId });
		assert.ok(chunks.length && chunks.every((c) => !('dispatchId' in c)));
		const rows = await agent.getConversation(conversationId, { userId });
		assert.ok(rows.length && rows.every((r) => !('dispatchId' in r)));
	});

	test("a turn's id is the agent's own, whatever the caller passes", async () => {
		const agent = new TestAgent('client-id');
		const conversationId = await agent.createConversationId(userId);
		const untrusted = { conversationId, userId, dispatchId: 'chosen-by-the-client' };
		const { dispatchId } = await agent.stream('hello', untrusted);
		assert.match(dispatchId ?? '', /^[0-9a-f-]{36}$/);
	});

	test('two canned tool calls never get the same interrupt id', async () => {
		const agent = new TestAgent('canned-ids');
		const pausedOn = async () => {
			const conversationId = await agent.createConversationId(userId);
			const paused = await agent.stream('what is the weather?', { conversationId, userId });
			await assert.rejects(paused.complete(), { name: 'InterruptRequiredException' });
			return (await agent.getPendingInterrupts(conversationId, { userId }))[0].id;
		};
		const uuid = /canned-tool-[0-9a-f]{8}-[0-9a-f-]{27}/;
		const [first, second] = [await pausedOn(), await pausedOn()];
		assert.match(first, uuid);
		assert.match(second, uuid);
		assert.notEqual(first, second);
	});
});

// ── createChat on the agent ──────────────────────────────────────────────────

/** A chat on the agent. `resume` returns nothing, as `agent.resume()` does. */
function chatOn(agent: TestAgent) {
	const errors: string[] = [];
	const interrupts: string[] = [];
	let reconnect = () => {};
	/** Stops the chunks, as a lost socket does. */
	let offline = false;
	const chat: ChatController = createChat({
		transport: realtimeTransport({
			subscribe: async (channelId, handler) => {
				const channel = await agent.getChannel(channelId, { userId });
				const options = typeof handler === 'function' ? { onMessage: handler } : handler;
				reconnect = options.onReconnect ?? reconnect;
				return channel.subscribe((chunk: AgentStreamChunk) => {
					if (!offline) options.onMessage(chunk);
				});
			},
			sendMessage: async (channelId, message, conversationId) => {
				const result = await agent.stream(message, {
					channelId,
					conversationId: conversationId ?? undefined,
					userId,
				});
				return JSON.parse(JSON.stringify(result));
			},
			resume: (channelId, responses, conversationId) =>
				agent.resume(channelId, responses, { conversationId: conversationId ?? undefined, userId }),
		}),
		api: {
			createConversation: async () => ({ conversationId: await agent.createConversationId(userId) }),
			getConversation: async (id) => ({ messages: await agent.getConversation(id, { userId }) }),
			getPendingInterrupts: async (id) => ({ interrupts: await agent.getPendingInterrupts(id, { userId }) }),
		},
		onError: (message) => errors.push(message),
		onInterrupt: (list) => interrupts.push(...list.map((i) => i.interruptId)),
	});
	return {
		chat,
		errors,
		interrupts,
		goOffline() {
			offline = true;
		},
		comeBack() {
			offline = false;
			reconnect();
		},
		approve: () =>
			chat.sendMessage({
				interruptResponses: interrupts.map((interruptId) => ({ interruptId, approved: true })),
			}),
	};
}

/** A chat whose turn waits for the approval of its tool call. */
async function pausedChat(agent: TestAgent) {
	const c = chatOn(agent);
	await c.chat.sendMessage('what is the weather?');
	await until(() => c.interrupts.length > 0, 'the pause');
	return c;
}

describe('createChat resumes a turn whose resume() returns no id', () => {
	const last = (chat: ChatController) => chat.getMessages().at(-1);

	test('after a dispatch that failed, the retry shows its answer', async () => {
		const agent = new TestAgent('retry-live');
		const c = await pausedChat(agent);
		agent.dispatch = async () => Promise.reject(new Error('dispatch failed'));
		await c.approve();
		assert.deepEqual(c.errors, ['dispatch failed']);
		agent.dispatch = undefined;
		await c.approve();
		await until(() => !c.chat.isLoading(), 'the answer');
		assert.match(last(c.chat)?.content ?? '', /22/);
		assert.equal(agent.toolRuns, 1);
		c.chat.destroy();
	});

	test('after a dispatch that failed, a reconnect finds the answer of the retry', async () => {
		const agent = new TestAgent('retry-reconnect');
		const c = await pausedChat(agent);
		const conversationId = c.chat.getConversationId() ?? '';
		agent.dispatch = async () => Promise.reject(new Error('dispatch failed'));
		await c.approve();
		agent.dispatch = undefined;
		c.goOffline();
		await c.approve();
		// The history now holds two approvals of the same interrupt, one of a turn that never ran.
		await until(async () => {
			const rows = await agent.getConversation(conversationId, { userId });
			return rows.at(-1)?.role === 'assistant';
		}, 'the saved answer');
		assert.equal(c.chat.isLoading(), true);
		c.comeBack();
		await until(() => !c.chat.isLoading(), 'the re-sync');
		assert.match(last(c.chat)?.content ?? '', /22/);
		assert.deepEqual(c.errors, ['dispatch failed']);
		c.chat.destroy();
	});

	test('a dispatch that was rejected but ran, then a retry: the chat ends with an answer', async () => {
		const agent = new TestAgent('rejected-but-ran');
		const c = await pausedChat(agent);
		agent.dispatch = async (_payload, run) => {
			await run();
			throw new Error('504');
		};
		await c.approve();
		assert.deepEqual(c.errors, ['504']);
		agent.dispatch = undefined;
		await c.approve();
		await until(() => !c.chat.isLoading(), 'an answer');
		assert.ok(last(c.chat)?.content);
		c.chat.destroy();
	});

	test('on an inferenceOnly agent, which keeps no rows', async () => {
		const agent = new TestAgent('inference-only', { inferenceOnly: true });
		const conversationId = crypto.randomUUID();
		const errors: string[] = [];
		const interrupts: string[] = [];
		const chat = createChat({
			transport: realtimeTransport({
				subscribe: async (channelId, handler) => {
					const channel = await agent.getChannel(channelId, { userId });
					return channel.subscribe(typeof handler === 'function' ? handler : handler.onMessage);
				},
				sendMessage: (channelId, message) => agent.stream(message, { channelId, conversationId, userId }),
				resume: (channelId, responses) => agent.resume(channelId, responses, { conversationId, userId }),
			}),
			api: {
				createConversation: async () => ({ conversationId }),
				getConversation: async () => ({ messages: [] }),
			},
			onError: (message) => errors.push(message),
			onInterrupt: (list) => interrupts.push(...list.map((i) => i.interruptId)),
		});
		await chat.sendMessage('what is the weather?');
		await until(() => interrupts.length > 0, 'the pause');
		await chat.sendMessage({ interruptResponses: [{ interruptId: interrupts[0], approved: true }] });
		await until(() => !chat.isLoading(), 'the answer');
		assert.match(last(chat)?.content ?? '', /22/);
		assert.deepEqual(errors, []);
		chat.destroy();
	});
});

// Checked by the compiler: what an app wrote against the types before turns had ids (a stub of
// stream()'s result, a custom transport) still type-checks.
test('code typed before turns had ids still compiles', async () => {
	type OldResult = Pick<AgentStreamResult, 'channelId' | 'channel' | 'complete'> & {
		toJSON(): { channelId: string; channel: null };
	};
	const result = (old: OldResult): AgentStreamResult => old;
	const subscribe: ChatTransport['subscribe'] = () => ({
		established: Promise.resolve(),
		unsubscribe() {},
		async *[Symbol.asyncIterator]() {},
	});
	const run = async (turn: { channelId: string }): Promise<{ channelId: string }> => ({ channelId: turn.channelId });
	const transport: ChatTransport = { subscribe, run };
	assert.equal(typeof result, 'function');
	assert.deepEqual(await transport.run({ channelId: 'c', conversationId: null, message: 'hi' }), { channelId: 'c' });
});

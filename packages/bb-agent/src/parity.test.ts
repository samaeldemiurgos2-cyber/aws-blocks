// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Local↔AWS parity for the session id a turn runs in.
 *
 * An `inferenceOnly` agent with `sessionScope: 'shared'` uses the caller's
 * `conversationId` itself as its session id. That id becomes the Strands
 * session id (only `[a-z0-9_-]`), a path in the session bucket, and on AWS the
 * AgentCore `runtimeSessionId` (33 to 256 characters, shorter ids are hashed).
 * Before the shared check in `validation.ts`, an id over 256 characters
 * dispatched locally and failed there with `StreamFailed: Internal error`,
 * while on AWS `stream()` rejected with AgentCore's raw `ValidationException`
 * (#1271). Both now reject it in `stream()`, before dispatch, with the same
 * named error.
 *
 * Each case runs against the local Agent and the deployed Agent. Neither runs a
 * turn: the local Agent's dispatch is replaced by a recorder, and the deployed
 * Agent's AgentCore client is stubbed, so the test captures what each would have
 * dispatched (and, on AWS, the `InvokeAgentRuntime` input).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Scope, isBlocksError } from '@aws-cdk-blocks/core';
import { Agent as MockAgent } from './agent.mock.js';
import { Agent as AwsAgent } from './agent.aws.js';
import type { AgentTurnPayload } from './agent.js';
import { AgentErrors } from './errors.js';
import type { AgentConfig } from './types.js';

const RUNTIME_ARN = 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/test-runtime';
const SHARED: AgentConfig = { systemPrompt: 'test', inferenceOnly: true, sessionScope: 'shared' };

let n = 0;
const uniqueId = () => `agent-parity-${Date.now()}-${n++}`;

/** What one Agent did with a `stream()` call: its outcome and what it dispatched. */
interface Outcome {
	/** The `name` of the error `stream()` rejected with, or `'ok'`. */
	result: string;
	/** Payloads handed to dispatch (the local Agent) or sent to AgentCore (the deployed Agent). */
	dispatched: number;
	/** The deployed Agent's `InvokeAgentRuntime` `runtimeSessionId`, when it sent one. */
	runtimeSessionId?: string;
}

async function settle(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
		return 'ok';
	} catch (err) {
		return err instanceof Error ? err.name : String(err);
	}
}

/** The local Agent, with dispatch replaced by a recorder so no turn runs. */
async function streamLocally(config: AgentConfig, conversationId: string, userId?: string): Promise<Outcome> {
	const agent = new MockAgent(new Scope(uniqueId()), 'agent', config);
	const payloads: AgentTurnPayload[] = [];
	(agent as unknown as { dispatchTurn(p: AgentTurnPayload): Promise<void> }).dispatchTurn = async (p) => {
		payloads.push(p);
	};
	const result = await settle(() => agent.stream('hi', { conversationId, userId }));
	return { result, dispatched: payloads.length };
}

/** The deployed Agent, with its AgentCore client stubbed. */
async function streamOnAws(config: AgentConfig, conversationId: string, userId?: string): Promise<Outcome> {
	const agent = new AwsAgent(new Scope(uniqueId()), 'agent', config);
	const sent: Array<{ runtimeSessionId?: string }> = [];
	(agent as unknown as { _agentCore: unknown })._agentCore = {
		send: async (command: { input: { runtimeSessionId?: string } }) => {
			sent.push(command.input);
			return {};
		},
	};
	const arnKey = `BB_AGENT_${agent.fullId}_RUNTIME_ARN`;
	process.env[arnKey] = RUNTIME_ARN;
	try {
		const result = await settle(() => agent.stream('hi', { conversationId, userId }));
		return { result, dispatched: sent.length, runtimeSessionId: sent[0]?.runtimeSessionId };
	} finally {
		delete process.env[arnKey];
	}
}

describe("sessionScope: 'shared' — the conversationId is the session id", () => {
	const rejected: Array<[string, string]> = [
		['257 characters, one over AgentCore runtimeSessionId limit', 'a'.repeat(257)],
		['2,000 characters', 'a'.repeat(2000)],
		['an upper-case letter, which Strands refuses in a session id', 'Conversation-1'],
		['a dot', 'conv.1'],
		['a slash', 'conv/1'],
		['a space', 'conv 1'],
	];
	for (const [label, conversationId] of rejected) {
		test(`both reject ${label} with InvalidUsage, before dispatch`, async () => {
			const local = await streamLocally(SHARED, conversationId);
			const aws = await streamOnAws(SHARED, conversationId);
			assert.deepStrictEqual(local, { result: AgentErrors.InvalidUsage, dispatched: 0 });
			assert.deepStrictEqual(aws, { result: AgentErrors.InvalidUsage, dispatched: 0, runtimeSessionId: undefined });
		});
	}

	test('the error is branded and names the limit, so it reaches an RPC client', async () => {
		const agent = new MockAgent(new Scope(uniqueId()), 'agent', SHARED);
		await assert.rejects(
			() => agent.stream('hi', { conversationId: 'a'.repeat(257) }),
			(err: unknown) => {
				assert.ok(isBlocksError(err, AgentErrors.InvalidUsage));
				assert.match((err as Error).message, /1 to 256 characters/);
				assert.match((err as Error).message, /\[a-z0-9_-\]/);
				return true;
			},
		);
	});

	test('both accept 256 characters, and AWS sends it unchanged as the runtime session id', async () => {
		const id = 'a'.repeat(256);
		assert.deepStrictEqual(await streamLocally(SHARED, id), { result: 'ok', dispatched: 1 });
		assert.deepStrictEqual(await streamOnAws(SHARED, id), { result: 'ok', dispatched: 1, runtimeSessionId: id });
	});

	test('both accept a short id, and AWS hashes it to AgentCore 33-character minimum', async () => {
		assert.deepStrictEqual(await streamLocally(SHARED, 'c1'), { result: 'ok', dispatched: 1 });
		const aws = await streamOnAws(SHARED, 'c1');
		assert.strictEqual(aws.result, 'ok');
		assert.match(aws.runtimeSessionId ?? '', /^[0-9a-f]{64}$/);
	});

	test('a turn without a conversationId is not checked', async () => {
		assert.deepStrictEqual(await streamLocally(SHARED, ''), { result: 'ok', dispatched: 1 });
		const aws = await streamOnAws(SHARED, '');
		assert.strictEqual(aws.result, 'ok');
		assert.match(aws.runtimeSessionId ?? '', /^turn-[0-9a-f-]{36}$/);
	});
});

describe("sessionScope: 'user' — the session id is a hash, so any conversationId fits", () => {
	const USER: AgentConfig = { systemPrompt: 'test', inferenceOnly: true, sessionScope: 'user' };
	for (const [label, conversationId] of [['257 characters', 'a'.repeat(257)], ['an upper-case letter', 'Conversation-1']] as const) {
		test(`both accept ${label}`, async () => {
			const local = await streamLocally(USER, conversationId, 'u1');
			const aws = await streamOnAws(USER, conversationId, 'u1');
			assert.deepStrictEqual(local, { result: 'ok', dispatched: 1 });
			assert.strictEqual(aws.result, 'ok');
			assert.match(aws.runtimeSessionId ?? '', /^u-[0-9a-f]{64}$/);
		});
	}
});

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The StartIngestion provider's handlers, run from the exact inline source the
 * Lambda deploys, with the Bedrock client stubbed. Bedrock runs one ingestion
 * job per data source at a time, so a deploy (or its rollback) that arrives
 * while a job runs must wait for it instead of failing.
 */

import assert from 'node:assert';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { INGESTION_STARTER_SOURCE } from './ingestion-starter.js';

type Sent = { command: string; input: Record<string, unknown> };
type Answer = (command: string, input: Record<string, unknown>) => unknown;

/** Load the inline handler source with a stubbed `@aws-sdk/client-bedrock-agent`. */
function load(answer: Answer, now: () => number = Date.now) {
	const sent: Sent[] = [];
	class Command {
		constructor(
			readonly name: string,
			readonly input: Record<string, unknown>,
		) {}
	}
	const sdk = {
		BedrockAgentClient: class {
			async send(cmd: Command) {
				// Plain objects of this realm: the handler builds its inputs inside the vm context.
				sent.push({ command: cmd.name, input: JSON.parse(JSON.stringify(cmd.input)) });
				return answer(cmd.name, cmd.input);
			}
		},
		ListIngestionJobsCommand: class extends Command {
			constructor(input: Record<string, unknown>) {
				super('ListIngestionJobs', input);
			}
		},
		StartIngestionJobCommand: class extends Command {
			constructor(input: Record<string, unknown>) {
				super('StartIngestionJob', input);
			}
		},
	};
	const warnings: unknown[][] = [];
	const module = { exports: {} as Record<string, (event: unknown) => Promise<Record<string, unknown>>> };
	const context = createContext({
		module,
		exports: module.exports,
		require: (id: string) => {
			assert.strictEqual(id, '@aws-sdk/client-bedrock-agent');
			return sdk;
		},
		console: { log: () => {}, warn: (...args: unknown[]) => warnings.push(args) },
		Date: { now },
		Number,
		String,
		Math,
	});
	runInContext(INGESTION_STARTER_SOURCE, context);
	return { handlers: module.exports, sent, warnings };
}

const PROPS = {
	KnowledgeBaseId: 'KB1',
	DataSourceId: 'DS1',
	Description: 'CDK Blocks deploy of content abc',
	MaxWaitSeconds: '600',
};

const jobs = (...statuses: string[]) => ({
	ingestionJobSummaries: statuses.map((status, i) => ({ ingestionJobId: `J${i}`, status })),
});

class BedrockError extends Error {
	constructor(name: string) {
		super(name);
		this.name = name;
	}
}

test('onEvent: Create and Update keep the stable physical id and record when the wait began; Delete keeps its id', async () => {
	const { handlers, sent } = load(
		() => {
			throw new Error('onEvent calls no API');
		},
		() => 1_000,
	);
	for (const RequestType of ['Create', 'Update']) {
		const out = await handlers.onEvent({ RequestType, ResourceProperties: PROPS, PhysicalResourceId: 'old' });
		assert.deepStrictEqual(JSON.parse(JSON.stringify(out)), {
			PhysicalResourceId: 'KB1-DS1-ingest',
			Data: { WaitStartedAt: '1000' },
		});
	}
	const deleted = await handlers.onEvent({
		RequestType: 'Delete',
		ResourceProperties: PROPS,
		PhysicalResourceId: 'KB1-DS1-ingest',
	});
	assert.strictEqual(deleted.PhysicalResourceId, 'KB1-DS1-ingest');
	assert.deepStrictEqual(sent, []);
});

test('isComplete: no running job starts one with the content description', async () => {
	const { handlers, sent } = load((command) =>
		command === 'ListIngestionJobs' ? jobs('COMPLETE', 'FAILED') : { ingestionJob: { ingestionJobId: 'NEW' } },
	);
	const out = await handlers.isComplete({
		RequestType: 'Update',
		ResourceProperties: PROPS,
		Data: { WaitStartedAt: String(Date.now()) },
	});
	assert.deepStrictEqual(JSON.parse(JSON.stringify(out)), {
		IsComplete: true,
		Data: { IngestionJobId: 'NEW', IngestionStatus: 'STARTED: ingestion job NEW' },
	});
	assert.deepStrictEqual(
		sent.map((s) => s.command),
		['ListIngestionJobs', 'StartIngestionJob'],
	);
	assert.deepStrictEqual(sent[0].input.knowledgeBaseId, 'KB1');
	assert.deepStrictEqual(sent[0].input.dataSourceId, 'DS1');
	assert.deepStrictEqual(sent[1].input, {
		knowledgeBaseId: 'KB1',
		dataSourceId: 'DS1',
		description: PROPS.Description,
	});
});

test('isComplete: a running job (STARTING, IN_PROGRESS or STOPPING) is waited for, never failed on', async () => {
	for (const status of ['STARTING', 'IN_PROGRESS', 'STOPPING']) {
		const { handlers, sent } = load(() => jobs(status, 'COMPLETE'));
		const out = await handlers.isComplete({
			RequestType: 'Update',
			ResourceProperties: PROPS,
			Data: { WaitStartedAt: String(Date.now()) },
		});
		assert.deepStrictEqual(JSON.parse(JSON.stringify(out)), { IsComplete: false }, status);
		assert.deepStrictEqual(
			sent.map((s) => s.command),
			['ListIngestionJobs'],
			`${status}: no start while it runs`,
		);
	}
});

test('isComplete: a rollback Update while a job runs waits too (no UPDATE_ROLLBACK_FAILED)', async () => {
	let running = true;
	const { handlers, sent } = load((command) => {
		if (command === 'ListIngestionJobs') return running ? jobs('IN_PROGRESS') : jobs('COMPLETE');
		return { ingestionJob: { ingestionJobId: 'ROLLBACK' } };
	});
	const rollback = {
		RequestType: 'Update',
		ResourceProperties: { ...PROPS, Description: 'CDK Blocks deploy of content old' },
		OldResourceProperties: PROPS,
		Data: { WaitStartedAt: String(Date.now()) },
	};
	assert.strictEqual((await handlers.isComplete(rollback)).IsComplete, false);
	running = false;
	assert.strictEqual((await handlers.isComplete(rollback)).IsComplete, true);
	assert.strictEqual(sent.at(-1)?.input.description, 'CDK Blocks deploy of content old');
});

test('isComplete: a job started between the check and the start (ConflictException) or throttling is retried', async () => {
	for (const name of ['ConflictException', 'ThrottlingException']) {
		const { handlers } = load((command) => {
			if (command === 'ListIngestionJobs') return jobs();
			throw new BedrockError(name);
		});
		const out = await handlers.isComplete({
			RequestType: 'Create',
			ResourceProperties: PROPS,
			Data: { WaitStartedAt: String(Date.now()) },
		});
		assert.strictEqual(out.IsComplete, false, name);
	}
});

test('isComplete: throttling on the job list is retried, and starts nothing', async () => {
	let throttled = true;
	const { handlers, sent } = load((command) => {
		if (command !== 'ListIngestionJobs') return { ingestionJob: { ingestionJobId: 'NEW' } };
		if (throttled) throw new BedrockError('ThrottlingException');
		return jobs();
	});
	const event = {
		RequestType: 'Update',
		ResourceProperties: PROPS,
		Data: { WaitStartedAt: String(Date.now()) },
	};
	assert.deepStrictEqual(JSON.parse(JSON.stringify(await handlers.isComplete(event))), { IsComplete: false });
	assert.deepStrictEqual(
		sent.map((s) => s.command),
		['ListIngestionJobs'],
	);
	throttled = false;
	assert.strictEqual((await handlers.isComplete(event)).IsComplete, true);
	assert.strictEqual(sent.at(-1)?.command, 'StartIngestionJob');
});

test('isComplete: a retried error past MaxWaitSeconds completes without a job, before the provider times out', async () => {
	for (const failing of ['ListIngestionJobs', 'StartIngestionJob']) {
		const { handlers, warnings } = load(
			(command) => {
				if (command === failing) throw new BedrockError('ThrottlingException');
				return jobs();
			},
			() => 600_000,
		);
		const out = await handlers.isComplete({
			RequestType: 'Update',
			ResourceProperties: PROPS,
			Data: { WaitStartedAt: '0' },
		});
		assert.strictEqual(out.IsComplete, true, failing);
		assert.match((out.Data as Record<string, string>).IngestionStatus, /^NOT_STARTED: .*ThrottlingException/);
		assert.strictEqual(warnings.length, 1, failing);
	}
});

test('isComplete: any other error from the job list fails the deploy', async () => {
	const { handlers } = load(() => {
		throw new BedrockError('AccessDeniedException');
	});
	await assert.rejects(
		handlers.isComplete({
			RequestType: 'Update',
			ResourceProperties: PROPS,
			Data: { WaitStartedAt: String(Date.now()) },
		}),
		{ name: 'AccessDeniedException' },
	);
});

test('isComplete: any other Bedrock error fails the deploy as before', async () => {
	const { handlers } = load((command) => {
		if (command === 'ListIngestionJobs') return jobs();
		throw new BedrockError('AccessDeniedException');
	});
	await assert.rejects(
		handlers.isComplete({
			RequestType: 'Create',
			ResourceProperties: PROPS,
			Data: { WaitStartedAt: String(Date.now()) },
		}),
		{ name: 'AccessDeniedException' },
	);
});

test('isComplete: past MaxWaitSeconds it stops waiting, warns, and lets the deploy finish without a new job', async () => {
	let clock = 0;
	const { handlers, sent, warnings } = load(
		() => jobs('IN_PROGRESS'),
		() => clock,
	);
	const event = { RequestType: 'Update', ResourceProperties: PROPS, Data: { WaitStartedAt: '0' } };
	clock = 599_000;
	assert.strictEqual((await handlers.isComplete(event)).IsComplete, false, 'still inside the wait');
	clock = 600_000;
	const out = await handlers.isComplete(event);
	assert.strictEqual(out.IsComplete, true);
	const data = out.Data as Record<string, string>;
	assert.strictEqual(data.IngestionJobId, '');
	// The stack output shows this, so the skipped job is visible without the Lambda log.
	assert.match(data.IngestionStatus, /^NOT_STARTED: .*J0.* is still running after 600 s/);
	assert.match(
		data.IngestionStatus,
		/aws bedrock-agent start-ingestion-job --knowledge-base-id KB1 --data-source-id DS1$/,
	);
	assert.ok(!sent.some((s) => s.command === 'StartIngestionJob'), 'no job is started');
	assert.strictEqual(warnings.length, 1);
	assert.match(String(warnings[0][0]), /start-ingestion-job/);
});

test('isComplete: Delete completes at once and calls nothing', async () => {
	const { handlers, sent } = load(() => {
		throw new Error('no call on Delete');
	});
	const out = await handlers.isComplete({ RequestType: 'Delete', ResourceProperties: PROPS });
	assert.strictEqual(out.IsComplete, true);
	assert.deepStrictEqual(sent, []);
});

test('isComplete: an s3:// source (no Description) starts its job with no description', async () => {
	const { handlers, sent } = load((command) =>
		command === 'ListIngestionJobs' ? jobs() : { ingestionJob: { ingestionJobId: 'S3' } },
	);
	const { Description: _omit, ...s3Props } = PROPS;
	await handlers.isComplete({
		RequestType: 'Create',
		ResourceProperties: s3Props,
		Data: { WaitStartedAt: String(Date.now()) },
	});
	assert.deepStrictEqual(sent.at(-1)?.input, { knowledgeBaseId: 'KB1', dataSourceId: 'DS1' });
});

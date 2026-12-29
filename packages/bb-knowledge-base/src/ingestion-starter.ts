// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The `StartIngestion` custom resource's handlers, deployed as inline Lambda
 * code behind a `cr.Provider` (`index.cdk.ts`, resource 7).
 *
 * Bedrock runs one ingestion job per data source at a time and refuses a
 * second `StartIngestionJob` while one is `STARTING`, `IN_PROGRESS` or
 * `STOPPING`. A fire-once call therefore failed any deploy made while the
 * previous deploy's job still ran, and its rollback (an Update with the old
 * properties) failed the same way, leaving the stack in
 * `UPDATE_ROLLBACK_FAILED`. These handlers wait instead:
 *
 * - `onEvent` calls nothing. On Create / Update it returns the stable physical
 *   id `<kb>-<ds>-ingest` and the time the wait began (`Data.WaitStartedAt`,
 *   which the provider framework hands to `isComplete`). Delete is a no-op.
 * - `isComplete` lists the data source's newest jobs. While one runs it answers
 *   `IsComplete: false`, so the provider polls again. Once none runs it starts a
 *   job (with the content fingerprint as `description`) and completes; a
 *   `ConflictException` (a job started in between) or throttling, on either
 *   call, is retried. After `MaxWaitSeconds` it stops waiting and completes
 *   without starting a job, so a deploy never fails on Bedrock's job timing.
 *   `Data.IngestionStatus`, which `index.cdk.ts` exposes as a stack output, then
 *   reads `NOT_STARTED: …` with the command to run (also logged as a warning);
 *   otherwise it reads `STARTED: …`. Any other error fails the deploy, as before.
 *
 * It does not wait for the job it starts: ingestion stays asynchronous
 * (`isSynced()` / `waitUntilSynced()`).
 *
 * CommonJS, using the AWS SDK v3 bundled in the Lambda Node.js runtime.
 * `ingestion-starter.test.ts` runs this exact source with the client stubbed.
 *
 * @internal
 */
export const INGESTION_STARTER_SOURCE = `
const { BedrockAgentClient, ListIngestionJobsCommand, StartIngestionJobCommand } = require('@aws-sdk/client-bedrock-agent');
const client = new BedrockAgentClient({});
const RUNNING = ['STARTING', 'IN_PROGRESS', 'STOPPING'];
const RETRY = ['ConflictException', 'ThrottlingException'];

function ids(event) {
	const p = event.ResourceProperties || {};
	return { knowledgeBaseId: p.KnowledgeBaseId, dataSourceId: p.DataSourceId };
}

exports.onEvent = async (event) => {
	if (event.RequestType === 'Delete') return { PhysicalResourceId: event.PhysicalResourceId };
	const { knowledgeBaseId, dataSourceId } = ids(event);
	return {
		PhysicalResourceId: knowledgeBaseId + '-' + dataSourceId + '-ingest',
		Data: { WaitStartedAt: String(Date.now()) },
	};
};

// Not complete, so the provider polls again; past MaxWaitSeconds, complete without a job and say so.
function waitOrGiveUp(event, reason) {
	const p = event.ResourceProperties || {};
	const { knowledgeBaseId, dataSourceId } = ids(event);
	const startedAt = Number((event.Data && event.Data.WaitStartedAt) || Date.now());
	if (Date.now() - startedAt < Number(p.MaxWaitSeconds || 0) * 1000) return { IsComplete: false };
	const status = 'NOT_STARTED: ' + reason + ' after ' + p.MaxWaitSeconds + ' s, so this deploy did not start an ' +
		'ingestion job, and deploying the same documents again does not start one. Once no job is running, run: ' +
		'aws bedrock-agent start-ingestion-job --knowledge-base-id ' + knowledgeBaseId + ' --data-source-id ' + dataSourceId;
	console.warn(status);
	return { IsComplete: true, Data: { IngestionJobId: '', IngestionStatus: status } };
}

exports.isComplete = async (event) => {
	if (event.RequestType === 'Delete') return { IsComplete: true };
	const p = event.ResourceProperties || {};
	const { knowledgeBaseId, dataSourceId } = ids(event);
	try {
		const listed = await client.send(new ListIngestionJobsCommand({
			knowledgeBaseId,
			dataSourceId,
			sortBy: { attribute: 'STARTED_AT', order: 'DESCENDING' },
			maxResults: 10,
		}));
		const running = (listed.ingestionJobSummaries || []).find((j) => RUNNING.includes(j.status));
		if (running) return waitOrGiveUp(event, 'ingestion job ' + running.ingestionJobId + ' is still running');
		const started = await client.send(new StartIngestionJobCommand({
			knowledgeBaseId,
			dataSourceId,
			...(p.Description ? { description: p.Description } : {}),
		}));
		const jobId = (started.ingestionJob && started.ingestionJob.ingestionJobId) || '';
		return { IsComplete: true, Data: { IngestionJobId: jobId, IngestionStatus: 'STARTED: ingestion job ' + jobId } };
	} catch (e) {
		if (e && RETRY.includes(e.name)) return waitOrGiveUp(event, 'Bedrock still answers ' + e.name);
		throw e;
	}
};
`;

/** How long a deploy waits for a running ingestion job before it gives up on starting one. */
export const INGESTION_MAX_WAIT_SECONDS = 45 * 60;

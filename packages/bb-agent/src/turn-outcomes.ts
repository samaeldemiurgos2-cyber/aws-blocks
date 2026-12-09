// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Where a turn records its terminal chunk (`done`, `error` or `interrupt`) just before it
 * publishes it, so `complete()` can still settle when that chunk went out before its Realtime
 * subscription existed. Realtime pub/sub is not durable: a chunk published while nobody is
 * subscribed is dropped. Internal: not in the package's export map.
 *
 * The record is a small object in the agent's session bucket, in every layer: the mock FileBucket
 * locally and S3 on AWS, where the turn runs on the AgentCore Runtime and `complete()` in the
 * Lambda. S3 reads are strongly consistent after a write, so a read issued after the write
 * completed sees it. On AWS a lifecycle rule expires the objects (index.cdk.ts); the mock has no
 * lifecycle rules, so locally they stay in `.cdk-blocks/local/data` until it is deleted.
 */

import type { FileBucket } from '@aws-cdk-blocks/bb-file-bucket';
import type { ChildLogger } from '@aws-cdk-blocks/bb-logger';
import { agentStreamChunkSchema } from './schemas.js';
import type { AgentStreamChunk } from './types.js';

/**
 * Key prefix of the outcome objects in the session bucket. The CDK layer expires it (index.cdk.ts).
 *
 * Session snapshots share the bucket under `<sessionId>/`, and a session id can be a caller's
 * conversationId (an `inferenceOnly` agent with `sessionScope: 'shared'`). The dot keeps the two
 * apart: Strands accepts only `[a-z0-9_-]` in a session id, so no session can be stored under this
 * prefix and expire with the outcomes.
 */
export const TURN_OUTCOME_PREFIX = 'bb-agent.turn-outcomes/';

/**
 * Days before S3 expires an outcome object. `complete()` reads an outcome when it subscribes,
 * which is moments after the turn ended in the case the record exists for.
 */
export const TURN_OUTCOME_EXPIRATION_DAYS = 1;

/**
 * How long a turn waits for its outcome write before publishing the terminal chunk anyway.
 * An S3 PutObject takes tens of milliseconds; the bound only keeps a degraded S3 from holding
 * back the chunk every subscriber is waiting for.
 */
const OUTCOME_WRITE_TIMEOUT_MS = 3000;

/** `stream()`/`resume()` mint dispatch ids with `crypto.randomUUID()`; anything else is never used as a key. */
const DISPATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The outcomes of an agent's turns, kept in its session bucket. A turn writes one and `complete()` reads it. */
export class TurnOutcomes {
	constructor(
		private readonly bucket: FileBucket,
		private readonly log: ChildLogger,
		private readonly writeTimeoutMs = OUTCOME_WRITE_TIMEOUT_MS,
	) {}

	/** Record `chunk` as the outcome of dispatch `dispatchId`. Never rejects: a lost record only loses the fallback. */
	async record(dispatchId: string, chunk: AgentStreamChunk): Promise<void> {
		if (!DISPATCH_ID.test(dispatchId)) return;
		const write = this.bucket.put(outcomeKey(dispatchId), JSON.stringify(chunk), {
			contentType: 'application/json',
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error(`timed out after ${this.writeTimeoutMs} ms`)),
				this.writeTimeoutMs,
			);
		});
		try {
			await Promise.race([write, timeout]);
		} catch (err) {
			// A write abandoned at the timeout can still fail later, with nobody left to handle it.
			write.catch(() => {});
			this.log.warn('Failed to record turn outcome', {
				dispatchId,
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			clearTimeout(timer);
		}
	}

	/** The recorded outcome, or null when the turn hasn't ended (or its outcome wasn't recorded). */
	async read(dispatchId: string): Promise<AgentStreamChunk | null> {
		if (!DISPATCH_ID.test(dispatchId)) return null;
		const file = await this.bucket.get(outcomeKey(dispatchId));
		if (!file) return null;
		const parsed = agentStreamChunkSchema.safeParse(JSON.parse(file.body.toString()));
		return parsed.success ? parsed.data : null;
	}
}

function outcomeKey(dispatchId: string): string {
	return `${TURN_OUTCOME_PREFIX}${dispatchId}.json`;
}

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Caller-input checks shared by the local and the deployed Agent. Both run them
 * from `AgentBase` (`agent.ts`) at the same point, so an id is accepted or
 * refused the same way in both environments.
 */
import { AgentErrors, blocksAgentError } from './errors.js';

/**
 * The longest caller-chosen session id: the AgentCore `runtimeSessionId` limit
 * (33 to 256 characters; a shorter id is hashed to 64 characters, see
 * `toRuntimeSessionId` in `agent.aws.ts`).
 */
export const MAX_SESSION_ID_LENGTH = 256;

/** The characters Strands accepts in a session id. */
const SESSION_ID_PATTERN = /^[a-z0-9_-]+$/;

/**
 * Throws `InvalidUsage` unless `conversationId` can be used as a session id as
 * it is: 1 to {@link MAX_SESSION_ID_LENGTH} characters of `[a-z0-9_-]`.
 *
 * Only an `inferenceOnly` agent with `sessionScope: 'shared'` uses the caller's
 * `conversationId` as its session id. Every other session id is either a
 * `createConversationId()` UUID or a fixed-length hash, so it always fits.
 * Without this check, an id over 256 characters failed differently in each
 * environment: locally the turn failed with `StreamFailed: Internal error`, and
 * on AWS `stream()` rejected with AgentCore's raw `ValidationException`.
 */
export function validateSharedSessionId(conversationId: string, method: string): void {
	if (conversationId.length <= MAX_SESSION_ID_LENGTH && SESSION_ID_PATTERN.test(conversationId)) return;
	throw blocksAgentError(
		AgentErrors.InvalidUsage,
		`${method}(): with sessionScope: 'shared', the conversationId is the session id, so it must be 1 to ${MAX_SESSION_ID_LENGTH} characters of [a-z0-9_-] (got ${conversationId.length} characters). Use a shorter id, or sessionScope: 'user', which hashes the id into the session key.`,
	);
}

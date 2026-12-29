// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Which turn a chunk or a history row belongs to. Internal: not in the package's export map.
 *
 * The turns of a conversation share a channel and a history, and both can hold something of an
 * earlier turn when the chat clients expect the current one: a chunk that arrives late, or an
 * eventually consistent read that is behind. The rules to tell them apart are all here.
 */

import { persistedTurnError, rowContinuesTurn } from './errors.js';

/**
 * What a turn writes on each of its chunks and history rows. Both are absent on what an agent
 * runtime that predates them wrote, and on `approval` rows, which are saved before the turn runs.
 */
export interface TurnTag {
	/** The `stream()` or `resume()` dispatch that runs the turn. Minted on the server, never taken from a caller. */
	dispatchId?: string;
	/** The interrupts the turn answers; empty when it is not a resume. */
	resumedInterruptIds?: string[];
}

/** A row of the persisted conversation, as the app's `getConversation` returns it. */
export interface HistoryRow extends TurnTag {
	role: string;
	content: string;
	metadata?: unknown;
}

/** What a client knows about the turn it sent. */
export interface SentTurn {
	/** From the call that sent it, when the app returns it, or from what the turn wrote (see {@link attribute}). */
	dispatchId?: string;
	/** For a resume, the ids of the interrupts it answers. */
	answers?: readonly string[];
	/** For a resume, the turn that paused on those interrupts, when known. */
	pausedDispatchId?: string;
	/**
	 * The turns the client already knew when it sent this one, so none of them is this one. A
	 * snapshot: an id first seen later can be this turn's.
	 */
	others: ReadonlySet<string>;
}

export type Attribution = 'own' | 'foreign' | 'unknown';

/**
 * Whether a chunk or row belongs to the turn. `unknown` when nothing says so: the fallback then is
 * to take it for the turn's, as the clients did before anything carried an id.
 *
 * | the turn's id | the chunk or row | |
 * | --- | --- | --- |
 * | any | has no id (older agent runtime) | unknown |
 * | known | has that id / another one | own / foreign |
 * | not known | has the id of a turn known before the send | foreign |
 * | not known, a message (older app method) | has any other id | unknown |
 * | not known, a resume | has another id, not what it answers (older runtime: final chunks only) | unknown |
 * | not known, a resume | answers exactly the same interrupts / does not | own / foreign |
 *
 * The answered interrupts identify a resume because only its sender knows them. They are not enough
 * alone: an interrupt's id is built from the model's tool-call id, which a provider can repeat, so a
 * turn that was known before is ruled out first.
 */
export function attribute(turn: SentTurn, { dispatchId, resumedInterruptIds }: TurnTag): Attribution {
	if (!dispatchId) return 'unknown';
	if (turn.dispatchId) return dispatchId === turn.dispatchId ? 'own' : 'foreign';
	if (turn.others.has(dispatchId)) return 'foreign';
	if (!turn.answers || !resumedInterruptIds) return 'unknown';
	const answered = new Set(resumedInterruptIds);
	return answered.size === new Set(turn.answers).size && turn.answers.every((id) => answered.has(id))
		? 'own'
		: 'foreign';
}

/**
 * The turn's dispatch id, from the call that sent it or, for a resume, from the rows it wrote. Those
 * come after the row of the pause it answers: a read without that row is behind, and the rows it has
 * for the same interrupts are of an earlier resume.
 */
export function identify(turn: SentTurn, history: readonly HistoryRow[]): string | undefined {
	if (turn.dispatchId || !turn.pausedDispatchId) return turn.dispatchId;
	const pause = history.findIndex((row) => row.role === 'interrupt' && row.dispatchId === turn.pausedDispatchId);
	if (pause === -1) return undefined;
	return history.slice(pause + 1).find((row) => attribute(turn, row) === 'own')?.dispatchId;
}

/** What a read of the persisted conversation says about a turn. */
export type TurnOutcome =
	| { state: 'running' }
	| { state: 'completed'; text: string }
	| { state: 'failed'; failure: { error: string; errorName?: string }; text?: string };

/** What the fallback for rows without ids has to go by (see {@link guessOutcome}). */
export interface ShownConversation {
	messages: readonly { id: string; role: string; content: string }[];
	/** The assistant message the turn writes to, and the text streamed to it. */
	bubble: string | null;
	text: string;
	/** Whether the turn before may have failed, or its outcome is not known. */
	priorTurnMayHaveFailed: boolean;
}

/**
 * How the turn stands, according to a read of the persisted conversation. The turn's own rows decide
 * it. A read without any says that the turn is not finished, if its last row names another turn.
 */
export function readOutcome(turn: SentTurn, history: readonly HistoryRow[], shown: ShownConversation): TurnOutcome {
	const dispatchId = identify(turn, history);
	const own = dispatchId ? history.filter((row) => row.dispatchId === dispatchId) : [];
	if (own.length) {
		// A turn writes its assistant row last. One that paused has none, and is not finished.
		const final = own.filter((row) => row.role === 'assistant').at(-1);
		return final ? outcomeOf(final) : { state: 'running' };
	}
	const last = history[history.length - 1];
	const isAnotherTurns = last !== undefined && attribute({ ...turn, dispatchId }, last) === 'foreign';
	// A resume that was not recognized in rows that carry ids has not written any yet.
	const isResumeWithoutRows = turn.answers !== undefined && history.some((row) => row.dispatchId);
	if (isAnotherTurns || isResumeWithoutRows) return { state: 'running' };
	return guessOutcome(history, shown);
}

function outcomeOf(final: HistoryRow): TurnOutcome {
	const failure = persistedTurnError(final);
	if (!failure) return { state: 'completed', text: final.content };
	// The row of a turn that threw has empty content even when text had streamed: keep that text.
	return { state: 'failed', failure, ...(final.content && { text: final.content }) };
}

/**
 * FALLBACK for a last row that can't be attributed: an older agent runtime saved it without an id,
 * or the app's `sendMessage` or `getConversation` does not pass the ids on. It is taken for the
 * turn's unless it looks like an earlier one's, which can be wrong:
 * the in-flight turn's user row is written after stream() returns, so the read can miss it and end
 * at the row of a turn before it.
 */
function guessOutcome(history: readonly HistoryRow[], shown: ShownConversation): TurnOutcome {
	const last = history[history.length - 1];
	if (last?.role !== 'assistant') return { state: 'running' };
	const outcome = outcomeOf(last);
	// A failure row could be the previous turn's when that turn may have failed too.
	if (outcome.state === 'failed' && shown.priorTurnMayHaveFailed) return { state: 'running' };
	if (last.content) {
		// Adopt the text ONLY if it extends what was streamed (or nothing was, and it is not the
		// previous turn's answer). Otherwise the row is an earlier turn's: adopting it would
		// overwrite live text with it and halt streaming.
		//
		// INVARIANT (resume path): a resume-start conversation must not end in a content-bearing
		// assistant row. A resume starts with no text, which every such row extends, so the resumed
		// turn would be closed early. Not reachable today: the backend does not persist an assistant
		// message on interrupt, so the last row is the raw empty-content interrupt row. A custom
		// getConversation adapter that role-filters to user/assistant could re-expose this by dropping
		// the interrupt row and surfacing a prior assistant row as the last one.
		return rowContinuesTurn(history, shown.messages, shown.bubble, shown.text) ? outcome : { state: 'running' };
	}
	return outcome.state === 'failed' ? outcome : { state: 'running' };
}

/** The interrupts recorded by an `interrupt` row. */
export function persistedInterrupts({ metadata }: HistoryRow): { id: string }[] {
	if (typeof metadata !== 'object' || metadata === null || !('interrupts' in metadata)) return [];
	const { interrupts } = metadata;
	if (!Array.isArray(interrupts)) return [];
	return interrupts.filter((i): i is { id: string } => typeof i === 'object' && typeof i?.id === 'string');
}

/** Which turn raised a pending interrupt, according to its row. */
export function interruptOwner(turn: SentTurn, history: readonly HistoryRow[], interruptId: string): Attribution {
	const raised = history.filter(
		(row) => row.role === 'interrupt' && persistedInterrupts(row).some((i) => i.id === interruptId),
	);
	return attribute(turn, raised.at(-1) ?? {});
}

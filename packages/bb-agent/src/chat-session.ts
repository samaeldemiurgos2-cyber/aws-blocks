// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The engine behind createChat() and the deprecated useChat(). Internal: not in the package's
 * export map.
 *
 * A {@link ChatSession} owns everything that belongs to one open conversation: its messages, its
 * ids, its turn and its subscriptions. A chat holds one session at a time ({@link OpenSession});
 * opening another conversation closes it. Late work is harmless because of who owns what, not
 * because it checks: a continuation holds its own session, so what it writes lands there, and the
 * app's callbacks are only reached through {@link ChatSession.emit}, which does nothing once the
 * session is closed.
 */

import { agentErrorFromChunk, persistedTurnError } from './errors.js';
import type { ApprovalMetadata, ChatMessage } from './index.chat.js';
import { Lifetime, type Operation, step } from './lifetime.js';
import { isTerminal, type TurnChunkFilter } from './transport.js';
import {
	attribute,
	type HistoryRow,
	identify,
	interruptOwner,
	persistedInterrupts,
	readOutcome,
	type SentTurn,
	type TurnOutcome,
	type TurnTag,
} from './turn-identity.js';
import type { AgentStreamChunk, InterruptResponse, JSONValue } from './types.js';

export interface PendingInterrupt {
	id: string;
	name: string;
	reason?: unknown;
}

/** The backend calls a session makes itself. */
export interface SessionApi {
	getConversation(id: string): Promise<{ messages: HistoryRow[] }>;
	getPendingInterrupts?(conversationId: string): Promise<{ interrupts: PendingInterrupt[] }>;
}

/** What a session tells the app. createChat and useChat map these onto their own callbacks. */
export interface SessionEvents {
	onMessagesChange?(messages: ChatMessage[]): void;
	onLoadingChange?(isLoading: boolean): void;
	onChunk?(chunk: AgentStreamChunk): void;
	/** `classified` is the branded error the server's classification maps to; `thrown` is what a failed call rejected with. */
	onError?(message: string, cause: { classified?: Error; thrown?: unknown }): void;
	onInterrupt?(interrupts: PendingInterrupt[]): void;
}

/** A promise with its settlers. Its rejection counts as handled: not every turn's is waited for. */
function deferred(): { promise: Promise<void>; resolve(): void; reject(err: unknown): void } {
	let resolve = (): void => {};
	let reject = (_err: unknown): void => {};
	const promise = new Promise<void>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	promise.catch(() => {});
	return { promise, resolve, reject };
}

let messageCounter = 0;
function nextId(): string {
	return `msg-${++messageCounter}-${Date.now()}`;
}

/**
 * Last-resort window (ms) of COMPLETE SILENCE after a reconnect. The failsafe is a
 * backstop, NOT the primary recovery (which is the done chunk / DB re-sync). It is
 * re-armed by every received chunk (see ChatSession.receive), so it only fires after a window
 * in which NO chunk at all arrived — not during a long tool-call/thinking gap or a slow
 * post-reconnect stream. On the multi-hour turns this feature targets, such gaps are
 * normal.
 *
 * This MUST comfortably exceed the Realtime transport's idle-timeout + reconnect budget
 * (API Gateway WebSocket: 10-min idle timeout, 2h max connection duration), otherwise a
 * perfectly normal idle → disconnect → reconnect cycle would trip a spurious 'Timed out'.
 * 11 minutes sits just above the 10-min idle timeout with margin for the reconnect.
 */
const RECONNECT_FAILSAFE_MS = 660_000;

/**
 * Coerce an arbitrary value into a {@link JSONValue} for audit metadata. A value that
 * is already JSON-round-trippable is kept as-is; anything else (a function, a symbol,
 * a cyclic object) becomes its string form, so metadata stays a clean JSONValue.
 */
function toJSONValue(value: unknown): JSONValue {
	try {
		// JSON.parse returns `any`, which is assignable to JSONValue without an
		// assertion — annotate the local so the type comes from the declaration,
		// not a cast. The round-trip guarantees the result is JSON-shaped.
		const parsed: JSONValue = JSON.parse(JSON.stringify(value));
		return parsed;
	} catch {
		return String(value);
	}
}

/**
 * Narrow an `unknown` message metadata value (customers pass their backend shape
 * straight through) into a JSON record for rendering. A plain object is round-tripped
 * to a clean {@link JSONValue} record via {@link toJSONValue}; a non-object (null,
 * string, array, undefined) yields `undefined`. This is the one narrow the chat clients
 * do so the customer never writes a per-call adapter.
 */
function asJSONRecord(value: unknown): Record<string, JSONValue> | undefined {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
	const json = toJSONValue(value);
	return typeof json === 'object' && json !== null && !Array.isArray(json) ? json : undefined;
}

/** The messages a UI shows for a persisted conversation: user, assistant and approval rows. */
function renderHistory(history: readonly HistoryRow[]): ChatMessage[] {
	return history.flatMap<ChatMessage>((row) => {
		const record = asJSONRecord(row.metadata);
		if (row.role === 'user' || row.role === 'assistant') {
			return [{ id: nextId(), role: row.role, content: row.content, metadata: record }];
		}
		if (row.role === 'approval') {
			// Project the narrowed record into the typed ApprovalMetadata shape:
			// read the known keys, keep the JSON-safe types.
			const metadata: ApprovalMetadata = {};
			const src = record ?? {};
			if (typeof src.approved === 'boolean') metadata.approved = src.approved;
			if (typeof src.trust === 'boolean') metadata.trust = src.trust;
			if (typeof src.toolName === 'string') metadata.toolName = src.toolName;
			if (src.input !== undefined) metadata.input = src.input;
			return [{ id: nextId(), role: 'approval', content: row.content, metadata }];
		}
		return [];
	});
}

/** The message shown for a decision, with only the fields that were set. */
function approvalMessage(response: InterruptResponse): ChatMessage {
	const metadata: ApprovalMetadata = {};
	if (response.approved !== undefined) metadata.approved = response.approved;
	if (response.trust !== undefined) metadata.trust = response.trust;
	if (response.toolName !== undefined) metadata.toolName = response.toolName;
	if (response.input !== undefined) metadata.input = toJSONValue(response.input);
	return { id: nextId(), role: 'approval', content: response.approved ? 'Approved' : 'Denied', metadata };
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * One turn: a message or a resume, from the send to its outcome. It owns the state that is
 * meaningless without it, so a turn that ends late changes nothing of the one that follows. A
 * session always has a current turn; before the first send it is an idle one.
 *
 * Its lifetime ends when the next turn starts or its session closes, which also stops its
 * operations and closes a stream it owns. It has an outcome earlier than that: see `bubble`.
 */
export class Turn extends Lifetime {
	/** Id of the assistant message the turn writes to. Null once the turn has its outcome. */
	bubble: string | null = null;
	/** Text streamed so far. */
	text = '';
	/**
	 * Whether the app shows the turn as running. Not the same as having no outcome: the failsafe
	 * stops the spinner of a turn that went silent, and a chunk that still arrives is applied.
	 */
	loading = false;
	/** Ids of the messages the turn added to the list, its bubble included. */
	readonly messageIds = new Set<string>();
	/**
	 * onError fires at most once per turn: a send rejection (e.g. a 504) can mean the turn started
	 * server-side, and its `error` chunk then describes the same failure.
	 */
	errorReported = false;
	/** What tells this turn's chunks and rows from those of the other turns of the conversation. */
	readonly sent: SentTurn;
	/** Chunks that arrived while the call that sends the turn was pending. Null when it is not. */
	#held: AgentStreamChunk[] | null = null;
	/** Settles that call: resolves when the turn was accepted, rejects when it was not or was abandoned. */
	readonly submission = deferred();
	#failsafe: ReturnType<typeof setTimeout> | undefined;
	#onSilence: (() => void) | undefined;
	#armedUntilIdentified = false;

	constructor(session: Lifetime, sent: SentTurn) {
		super();
		this.sent = sent;
		this.endWith(session);
		this.onClose(() => {
			this.disarmFailsafe();
			this.#held = null;
			this.submission.reject(new Error('The turn was abandoned'));
		});
	}

	/** Whether the call that sends the turn is pending, so its id may still be about to be known. */
	get submitting(): boolean {
		return this.#held !== null;
	}

	/** Whether chunks wait for that call. */
	get holdsChunks(): boolean {
		return !!this.#held?.length;
	}

	/** The call that sends the turn is about to be made. */
	submit(): void {
		this.#held = [];
	}

	/** Keep a chunk until the call settles. */
	hold(chunk: AgentStreamChunk): void {
		this.#held?.push(chunk);
	}

	/** The call settled. Returns the chunks that were held. */
	release(): AgentStreamChunk[] {
		const held = this.#held ?? [];
		this.#held = null;
		this.identified();
		return held;
	}

	/**
	 * Arm the failsafe, if it is not, only because the turn can't be told from others yet: were it
	 * never to be, its own `done` would not be taken for its own, and nothing else would end it.
	 */
	armUntilIdentified(onSilence: () => void): void {
		if (this.#failsafe !== undefined) return;
		this.armFailsafe(onSilence);
		this.#armedUntilIdentified = true;
	}

	/** It can be: disarm the failsafe if that was the only reason for it. */
	identified(): void {
		if (this.#armedUntilIdentified) this.disarmFailsafe();
	}

	/** Whether the turn is running and nothing has decided its outcome. */
	get inFlight(): boolean {
		return this.bubble !== null && this.loading;
	}

	/** The turn has its outcome. */
	end(): void {
		this.bubble = null;
		this.loading = false;
		this.disarmFailsafe();
	}

	/** Call `onSilence` unless something is heard from the turn within RECONNECT_FAILSAFE_MS. */
	armFailsafe(onSilence: () => void): void {
		if (this.closed) return;
		this.disarmFailsafe();
		this.#onSilence = onSilence;
		this.#failsafe = setTimeout(() => {
			this.#failsafe = undefined;
			onSilence();
		}, RECONNECT_FAILSAFE_MS);
	}

	/** A chunk proves the stream is alive: restart the failsafe's countdown if it is armed. */
	heard(): void {
		if (this.#failsafe !== undefined && this.#onSilence) this.armFailsafe(this.#onSilence);
	}

	disarmFailsafe(): void {
		clearTimeout(this.#failsafe);
		this.#failsafe = undefined;
		this.#armedUntilIdentified = false;
	}
}

/** The state of one open conversation. See the module comment. */
export class ChatSession extends Lifetime {
	/** The conversation, or null until the first turn creates it (and always for an inference-only chat). */
	conversationId: string | null;
	/**
	 * Inference-only chats have no persisted id, so the channel is a random UUID. It is remembered
	 * so a resume reuses the interrupted turn's channel.
	 */
	#inferenceChannelId: string | null = null;
	#messages: ChatMessage[];
	/** While the first load runs, `#messages` are those of the conversation shown before. */
	#showsPreviousConversation: boolean;
	#turn: Turn = new Turn(this, { others: new Set() });
	/** Every turn of the conversation this session has seen, live or in the history. */
	readonly #seenTurns = new Set<string>();
	/** Those of them that ended or paused. Nothing they still send is of use. */
	readonly #endedTurns = new Set<string>();
	/** The turn that paused on an interrupt, by the interrupt's id. */
	readonly #pausedTurns = new Map<string, string>();
	#load: Lifetime | null = null;
	/** The last value the app was told, by this session or the one it replaced. */
	#announcedLoading: boolean;
	/**
	 * Whether the turn before the in-flight one may have ended in a failure (or its outcome is
	 * unknown). The backend writes a turn's user row inside the turn, after `stream()` returns,
	 * so a reconnect read can miss it and end at the previous turn's last row. When that row
	 * may be a failure, an error row in the read cannot be tied to the in-flight turn.
	 */
	#priorTurnMayHaveFailed = false;

	/**
	 * `previous` is the session this one replaces. When `conversationId` is an existing conversation,
	 * its messages stay in view until the history of this one arrives.
	 */
	constructor(
		private readonly api: SessionApi,
		private readonly events: SessionEvents,
		conversationId: string | null = null,
		previous?: ChatSession,
	) {
		super();
		this.conversationId = conversationId;
		this.#showsPreviousConversation = conversationId !== null && previous !== undefined;
		this.#messages = this.#showsPreviousConversation && previous ? previous.messages : [];
		this.#announcedLoading = previous ? previous.#announcedLoading : false;
	}

	get messages(): ChatMessage[] {
		return this.#messages;
	}

	get turn(): Turn {
		return this.#turn;
	}

	get loading(): boolean {
		return this.#turn.loading;
	}

	/** The one way to the app's callbacks. Nothing passes once the session is closed. */
	private emit(notify: (events: SessionEvents) => void): void {
		if (!this.closed) notify(this.events);
	}

	notifyMessages(): void {
		this.emit((events) => events.onMessagesChange?.(this.#messages));
	}

	/**
	 * Tell the app the loading state if it changed since it was last told. Comparing with what was
	 * told, not with the state before, keeps the app right when a callback starts or ends a turn.
	 */
	notifyLoading(): void {
		if (this.closed || this.#announcedLoading === this.loading) return;
		this.#announcedLoading = this.loading;
		this.emit((events) => events.onLoadingChange?.(this.loading));
	}

	private notifyInterrupts(interrupts: PendingInterrupt[]): void {
		this.emit((events) => events.onInterrupt?.(interrupts));
	}

	private reportError(turn: Turn, message: string, cause: { classified?: Error; thrown?: unknown }): void {
		if (turn.errorReported) return;
		turn.errorReported = true;
		this.emit((events) => events.onError?.(message, cause));
	}

	/** The conversation's id, creating it on the first turn (null stays null for an inference-only chat). */
	*ensureConversation(create: () => Promise<{ conversationId: string }>): Operation<string | null> {
		if (!this.conversationId) this.adopt(yield* step(create));
		return this.conversationId;
	}

	/** Take a conversation that was created for this session. The first one stays when two calls raced. */
	adopt(created: { conversationId: string }): void {
		this.conversationId ||= created.conversationId;
	}

	/** The channel for a turn: the conversation's, or the inference-only one (see #inferenceChannelId). */
	channelFor(input: string | InterruptResponse[]): string {
		if (this.conversationId) return this.conversationId;
		if (typeof input === 'string' || !this.#inferenceChannelId) this.#inferenceChannelId = crypto.randomUUID();
		return this.#inferenceChannelId;
	}

	/**
	 * Start a turn: end the previous one, show the message (or the decisions) and an empty
	 * assistant message, and set loading. The caller then sends it, as an operation of the turn.
	 */
	begin(input: string | InterruptResponse[]): Turn {
		this.#turn.close();
		const answers = typeof input === 'string' ? undefined : input.map((response) => response.interruptId);
		const turn = new Turn(this, {
			answers,
			pausedDispatchId: answers?.map((id) => this.#pausedTurns.get(id)).find((id) => id !== undefined),
			others: new Set(this.#seenTurns),
		});
		this.#turn = turn;
		turn.submit();
		// A send that does not wait for loadConversation() belongs to the new conversation only.
		const shown = this.#showsPreviousConversation ? [] : this.#messages;
		this.#showsPreviousConversation = false;

		const added: ChatMessage[] =
			typeof input === 'string'
				? [{ id: nextId(), role: 'user', content: input }]
				: input.map((response) => approvalMessage(response));
		// A resume writes to an assistant message that is still empty, if there is one.
		const reused = typeof input === 'string' ? undefined : shown.find((m) => m.role === 'assistant' && !m.content);
		if (!reused) added.push({ id: nextId(), role: 'assistant', content: '' });
		turn.bubble = (reused ?? added[added.length - 1]).id;
		for (const message of added) turn.messageIds.add(message.id);
		turn.messageIds.add(turn.bubble);

		this.#messages = [...shown, ...added];
		this.notifyMessages();
		// That callback can have abandoned the turn already.
		if (turn.closed) return turn;
		turn.loading = true;
		this.notifyLoading();
		return turn;
	}

	/** The backend accepted the turn. `dispatchId` is its id, when the app's method returned it. */
	submitted(turn: Turn, dispatchId: string | undefined): void {
		turn.sent.dispatchId ??= dispatchId;
		const held = turn.release();
		turn.submission.resolve();
		for (const chunk of held) {
			// A callback for one of them can have started the next turn, or left the conversation.
			if (turn.closed) return;
			this.receive(turn, chunk);
		}
	}

	/** What `turn`'s subscription needs to keep the chunks of other turns out of its stream. */
	filterFor(turn: Turn): TurnChunkFilter {
		return { submitted: turn.submission.promise, accepts: (chunk) => !turn.closed && this.accepts(turn, chunk) };
	}

	/**
	 * Whether a chunk is taken for the turn's (see {@link attribute} for the rules). A turn that has
	 * its outcome, or that was never sent, claims no chunks: the subscription of useChat then follows
	 * the conversation, whoever sends the next turn. What an ended turn still sends is dropped there too.
	 */
	private accepts(turn: Turn, chunk: AgentStreamChunk): boolean {
		if (!turn.bubble) {
			return (
				chunk.dispatchId === turn.sent.dispatchId ||
				attribute({ others: this.#endedTurns }, chunk) !== 'foreign'
			);
		}
		if (chunk.dispatchId) this.#seenTurns.add(chunk.dispatchId);
		const owner = attribute(turn.sent, chunk);
		if (owner === 'own' && !turn.sent.dispatchId) {
			turn.sent.dispatchId = chunk.dispatchId;
			turn.identified();
		}
		// The final chunk of a turn never heard of, while this one is not recognized: were it this one's
		// after all, no other would come. Don't wait forever.
		const isUnexpected =
			owner === 'foreign' && !turn.sent.dispatchId && !turn.sent.others.has(chunk.dispatchId ?? '');
		if (isUnexpected && isTerminal(chunk)) turn.armUntilIdentified(() => this.giveUp(turn));
		return owner !== 'foreign';
	}

	/** Drive the state from one chunk that arrived for `turn`. */
	receive(turn: Turn, chunk: AgentStreamChunk): void {
		// While the send is pending, the turn's id may be about to be known. A chunk that it will decide
		// about waits for that, and so do those that follow it, to keep their order.
		const isUndecided = chunk.dispatchId !== undefined && attribute(turn.sent, chunk) === 'unknown';
		if (turn.submitting && (isUndecided || turn.holdsChunks)) {
			turn.hold(chunk);
			turn.armUntilIdentified(() => this.giveUp(turn));
			return;
		}
		// Before anything else: a chunk of another turn proves nothing about this one.
		if (!this.accepts(turn, chunk)) return;
		this.recordTurn(chunk, chunk.type === 'interrupt' ? chunk.interrupts : undefined, isTerminal(chunk));
		turn.heard();
		this.emit((events) => events.onChunk?.(chunk));

		if (chunk.type === 'text-delta' && chunk.text && turn.bubble) {
			turn.text += chunk.text;
			this.write(turn.bubble, turn.text);
		} else if (chunk.type === 'done') {
			if (chunk.text && turn.bubble) {
				turn.text = chunk.text;
				this.write(turn.bubble, chunk.text);
			}
			this.endTurn(turn, { failed: false, keepEmpty: true });
			this.notifyLoading();
		} else if (chunk.type === 'error') {
			this.failTurn(turn, chunk);
		} else if (chunk.type === 'interrupt' && chunk.interrupts) {
			this.pauseTurn(turn, chunk.interrupts);
		}
	}

	/** The call that sends the turn was rejected, or its subscription failed. */
	sendFailed(turn: Turn, err: unknown): void {
		// The turn may still have run (and failed) server-side: a 504 often means it started. What it
		// saved is shown when the conversation is loaded again.
		turn.release();
		turn.submission.reject(err);
		const dropped = this.endTurn(turn, { failed: true, keepEmpty: false });
		this.notifyLoading();
		if (dropped) this.notifyMessages();
		this.reportError(turn, errorMessage(err), { thrown: err });
	}

	/** The turn's stream ended without a terminal chunk, on its own or with `err`. */
	streamEnded(turn: Turn, err?: { thrown: unknown }): void {
		// The bubble stays, but `loading` must not: it would make every later send be dropped.
		turn.loading = false;
		this.notifyLoading();
		if (err) this.reportError(turn, errorMessage(err.thrown), err);
	}

	/**
	 * The turn's connection was lost. Armed for ANY reason but 'client' (our own unsubscribe): a
	 * terminal drop ('error', 'timeout' or 'unknown', e.g. every resubscribe was refused, or the
	 * retries ran out) comes with no onReconnect, so nothing else would end a turn in flight. A drop
	 * that does recover re-arms on its next chunk and is resolved by its terminal chunk or the
	 * re-sync, so arming for it does no harm.
	 */
	connectionLost(turn: Turn, reason: string): void {
		if (reason !== 'client') this.expectSignOfLife(turn);
	}

	/**
	 * Remember the turn a chunk or a history row belongs to, and what is known to be over. A pause seen
	 * live is not replaced by one of a history read, which can be behind it.
	 */
	private recordTurn({ dispatchId }: TurnTag, pausedOn: readonly { id: string }[] | undefined, ended: boolean): void {
		if (!dispatchId) return;
		this.#seenTurns.add(dispatchId);
		if (ended) this.#endedTurns.add(dispatchId);
		for (const { id } of pausedOn ?? []) this.#pausedTurns.set(id, dispatchId);
	}

	private recordHistory(history: readonly HistoryRow[]): void {
		const live = new Map(this.#pausedTurns);
		for (const row of history) {
			const pausedOn = row.role === 'interrupt' ? persistedInterrupts(row) : undefined;
			this.recordTurn(row, pausedOn, row.role === 'assistant' || row.role === 'interrupt');
		}
		for (const [id, dispatchId] of live) this.#pausedTurns.set(id, dispatchId);
	}

	/**
	 * Re-sync from the DB after the transport reconnected. Chunks published while the socket was
	 * down were missed, so the persisted conversation says how the turn stands:
	 * - completed: adopt its final text and end it, the `done` chunk was lost;
	 * - failed: end it as failed and report the recorded error, the `error` chunk was lost;
	 * - still running: wait for the terminal chunk on the resubscribed channel, with the failsafe
	 *   armed so the spinner can't hang if that one is lost too.
	 * Pending interrupts are read as well: the `interrupt` chunk may have been the lost one.
	 *
	 * While the call that sends the turn is pending, its id may be about to be known: the read waits.
	 */
	resync(turn: Turn): void {
		const { conversationId } = this;
		if (!conversationId) return;
		void turn.run(() => this.resyncSteps(turn, conversationId));
	}

	private *resyncSteps(turn: Turn, conversationId: string): Operation<void> {
		const wasInFlight = turn.bubble !== null;
		if (turn.submitting) {
			this.expectSignOfLife(turn);
			yield* step(() => turn.submission.promise.catch(() => {}));
		}
		try {
			const { messages: history } = yield* step(() => this.api.getConversation(conversationId));
			this.recordHistory(history);
			// A terminal chunk can have ended the turn while the read was on its way. It is the newer of
			// the two: the read is eventually consistent and can be behind it.
			if (wasInFlight && turn.inFlight) this.apply(turn, this.outcome(turn, history));

			const pending = yield* this.pendingInterrupts(conversationId);
			// The read can be behind and still list the interrupt that this turn answers.
			const interrupts = pending.filter(({ id }) => interruptOwner(turn.sent, history, id) !== 'foreign');
			// Again only for a turn still in flight: this read can list an interrupt that was resolved
			// since, and showing it would reopen a turn that already ended.
			if (interrupts.length && wasInFlight && turn.inFlight) this.pauseTurn(turn, interrupts, true);
		} catch (err) {
			this.reportError(turn, errorMessage(err), { thrown: err });
			// Nothing was learned, so wait like for a turn that is still running.
			this.expectSignOfLife(turn);
		}
	}

	/**
	 * Load the conversation's history and pending interrupts, replacing a load of it that is still
	 * running. `prepare` runs first. Resolves when done, or at once when the load is replaced or
	 * the session closes; rejects when one of its requests fails before that.
	 */
	async load(prepare?: () => PromiseLike<unknown>): Promise<void> {
		this.#load?.close();
		const load = this.child();
		this.#load = load;
		await load.run(() => this.loadSteps(prepare));
	}

	private *loadSteps(prepare?: () => PromiseLike<unknown>): Operation<void> {
		const { conversationId } = this;
		if (!conversationId) return;
		if (prepare) {
			// It can replace the subscription of the turn in flight, whose final chunk is then lost when it
			// comes in between or when this fails. The read below can be too old to tell.
			this.expectSignOfLife(this.#turn);
			yield* step(prepare);
		}
		const turnBefore = this.#turn;
		const wasInFlight = turnBefore.inFlight;
		const { messages: history } = yield* step(() => this.api.getConversation(conversationId));
		this.recordHistory(history);
		const isNewer = this.#turn !== turnBefore || (wasInFlight && !turnBefore.inFlight);
		this.showHistory(history, isNewer);
		const interrupts = yield* this.pendingInterrupts(conversationId);
		if (!interrupts.length) return;
		const turn = this.#turn;
		const isPaused = interrupts.some(({ id }) => interruptOwner(turn.sent, history, id) === 'own');
		if (turn.inFlight && isPaused) this.pauseTurn(turn, interrupts, true);
		else this.notifyInterrupts(interrupts);
	}

	private *pendingInterrupts(conversationId: string): Operation<PendingInterrupt[]> {
		const read = this.api.getPendingInterrupts?.bind(this.api);
		if (!read) return [];
		const { interrupts } = yield* step(() => read(conversationId));
		return interrupts;
	}

	/**
	 * Show the persisted conversation. The current turn stays in view when it is in flight, or when it
	 * was sent or ended after this read started (`isNewer`): the read can be behind it. A turn in flight
	 * whose outcome is in the read ends here, because its final chunk can have been missed.
	 */
	private showHistory(history: readonly HistoryRow[], isNewer: boolean): void {
		const turn = this.#turn;
		let rendered = renderHistory(history);
		let outcome: TurnOutcome = { state: 'running' };
		if (turn.inFlight || isNewer) {
			const own = this.#messages.filter((m) => turn.messageIds.has(m.id));
			const sent = own.find((m) => m.role === 'user');
			const lastSaved = rendered.filter((m) => m.role === 'user').at(-1);
			const isSaved = !sent || lastSaved?.content === sent.content;
			if (isSaved && !turn.submitting) outcome = this.outcome(turn, history);
			// When the read has the turn's outcome, the persisted rows show it. The chunks that are
			// still on their way then have nothing to add to them.
			if (outcome.state === 'running') {
				const { dispatchId } = turn.sent;
				const others = history.filter((row) => !dispatchId || row.dispatchId !== dispatchId);
				if (others.length < history.length) rendered = renderHistory(others);
				rendered.length -= this.persistedCount(own, rendered);
				rendered.push(...own);
			}
		}
		// The outcome of a turn that was sent or ended meanwhile is newer than the read.
		if (!isNewer || turn.bubble) {
			this.#priorTurnMayHaveFailed = persistedTurnError(history[history.length - 1]) !== undefined;
		}
		this.#showsPreviousConversation = false;
		this.#messages = rendered;
		this.notifyMessages();
		if (!turn.inFlight || outcome.state === 'running') return;
		if (outcome.state === 'failed') {
			this.failTurn(turn, outcome.failure);
		} else {
			this.endTurn(turn, { failed: false, keepEmpty: true });
			this.notifyLoading();
		}
	}

	/** How many rows at the end of `rendered` are the turn's `own` messages, already persisted. */
	private persistedCount(own: readonly ChatMessage[], rendered: readonly ChatMessage[]): number {
		const sent = own.filter((m) => m.role !== 'assistant');
		const tail = rendered.slice(-sent.length || rendered.length);
		const persisted = sent.every((message, i) => {
			const row = tail[i];
			if (row?.role !== message.role) return false;
			// The row of a decision holds the answer sent to the agent ('yes'), not the text shown for it.
			return message.role === 'approval' || row.content === message.content;
		});
		return persisted ? sent.length : 0;
	}

	/** How the turn in flight stands, according to a read of the persisted conversation. */
	private outcome(turn: Turn, history: readonly HistoryRow[]): TurnOutcome {
		turn.sent.dispatchId ??= identify(turn.sent, history);
		return readOutcome(turn.sent, history, {
			messages: this.#messages,
			bubble: turn.bubble,
			text: turn.text,
			priorTurnMayHaveFailed: this.#priorTurnMayHaveFailed,
		});
	}

	private apply(turn: Turn, outcome: TurnOutcome): void {
		if (outcome.state === 'running') {
			this.expectSignOfLife(turn);
			return;
		}
		if (outcome.text !== undefined && turn.bubble) {
			turn.text = outcome.text;
			this.write(turn.bubble, outcome.text);
		}
		if (outcome.state === 'failed') {
			this.failTurn(turn, outcome.failure);
		} else {
			this.endTurn(turn, { failed: false, keepEmpty: true });
			this.notifyLoading();
		}
	}

	/** End a turn on a live `error` chunk, or on the error row a re-sync finds when that was missed. */
	private failTurn(turn: Turn, failure: { error?: string; errorName?: string }): void {
		if (this.endTurn(turn, { failed: true, keepEmpty: false })) this.notifyMessages();
		this.notifyLoading();
		// A server-classified failure (errorName) also passes the branded error, so call sites can
		// isBlocksError() on it.
		const classified = failure.errorName ? agentErrorFromChunk(failure) : undefined;
		this.reportError(turn, failure.error ?? 'Unknown error', { classified });
	}

	/**
	 * The turn waits for a decision: from a live `interrupt` chunk, or a pending interrupt a re-sync
	 * found (which leaves an empty bubble in place, for the resumed turn to write to). The failsafe
	 * is disarmed with it, so it can't fire while the user is deciding.
	 */
	private pauseTurn(turn: Turn, interrupts: PendingInterrupt[], keepEmpty = false): void {
		if (this.endTurn(turn, { failed: false, keepEmpty })) this.notifyMessages();
		this.notifyLoading();
		this.notifyInterrupts(interrupts);
	}

	/**
	 * Record that the turn has its outcome, before any callback is told. Unless `keepEmpty`, its
	 * bubble is dropped when nothing was written to it. Returns whether it was.
	 */
	private endTurn(turn: Turn, { failed, keepEmpty }: { failed: boolean; keepEmpty: boolean }): boolean {
		const { bubble } = turn;
		turn.end();
		if (turn === this.#turn) this.#priorTurnMayHaveFailed = failed;
		if (keepEmpty) return false;
		const kept = this.#messages.filter((m) => m.id !== bubble || m.content);
		if (kept.length === this.#messages.length) return false;
		this.#messages = kept;
		return true;
	}

	/** Wait for the turn's next chunk, but not forever: complete silence ends its loading. */
	private expectSignOfLife(turn: Turn): void {
		if (turn.loading) turn.armFailsafe(() => this.giveUp(turn));
	}

	/** The failsafe fired. A chunk that still arrives is applied. */
	private giveUp(turn: Turn): void {
		if (!turn.loading) return;
		turn.loading = false;
		this.#priorTurnMayHaveFailed = true;
		this.notifyLoading();
		this.reportError(turn, 'Timed out waiting for the agent to respond after reconnect.', {});
	}

	/** Set the text of one message. */
	private write(id: string, content: string): void {
		this.#messages = this.#messages.map((m) => (m.id === id ? { ...m, content } : m));
		this.notifyMessages();
	}
}

/** The session of the conversation a chat has open. All a chat controller holds. */
export class OpenSession {
	#current: ChatSession;

	constructor(
		private readonly api: SessionApi,
		private readonly events: SessionEvents,
	) {
		this.#current = new ChatSession(api, events);
	}

	/** The open session, or the last one, closed, after destroy(). */
	get current(): ChatSession {
		return this.#current;
	}

	/** Start over: the next turn creates a conversation. */
	startNew(): void {
		const session = this.replace(null);
		session.notifyMessages();
		session.notifyLoading();
	}

	/**
	 * Open an existing conversation and load it (see ChatSession.load). The one that is already
	 * open is reloaded in its own session, so a turn that runs in it keeps running.
	 */
	load(conversationId: string, prepare?: (session: ChatSession) => PromiseLike<unknown>): Promise<void> {
		const session = this.#current.conversationId === conversationId ? this.#current : this.replace(conversationId);
		// The turn that ran in the conversation shown before is gone, and its loading with it.
		session.notifyLoading();
		return session.load(prepare && (() => prepare(session)));
	}

	destroy(): void {
		this.#current.close();
	}

	private replace(conversationId: string | null): ChatSession {
		const previous = this.#current;
		// Only destroy() leaves a closed session here, and a destroyed chat opens no other.
		if (previous.closed) return previous;
		const session = new ChatSession(this.api, this.events, conversationId, previous);
		this.#current = session;
		previous.close();
		return session;
	}
}

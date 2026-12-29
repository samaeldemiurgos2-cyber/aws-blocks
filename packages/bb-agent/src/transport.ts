// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The compute-agnostic transport seam for the client-facing chat API.
 *
 * A `ChatTransport` is the ONE variable piece across runtimes: it knows how to
 * *run* a turn (produce chunks) and how to *subscribe* to a turn's chunks
 * (consume them). Everything runtime-specific — Lambda + Realtime today, an
 * AgentCore socket or a container tomorrow — lives inside a transport, so the
 * client API (`createChat`) never names a runtime.
 *
 * The transport exposes exactly the two primitives the flexible API (§3) is
 * built from: `run` (produce) and `subscribe` (consume). `createChat`'s easy
 * default fuses them into one call so the common case is correct by construction
 * (no subscribe-before-send race); the primitives stay reachable for fan-out,
 * observer-only attach, and decoupled produce/consume.
 */

import type { DisconnectReason, RealtimeChannelDescriptor } from '@aws-cdk-blocks/bb-realtime';
import type { AgentStreamChunk, InterruptResponse } from './types.js';

/**
 * The wire format an app's `subscribe` adapter hands to `channel.subscribe(...)` to
 * hydrate a live channel. Re-exported from `@aws-cdk-blocks/bb-realtime` so transport
 * consumers (and `createChat` users typing a `refresh` return) can name it without a
 * second import, and so a `refresh` typed against it is the exact type bb-realtime's
 * `SubscribeOptions.refresh` expects.
 */
export type { RealtimeChannelDescriptor };

/**
 * A request to run one turn on the backend.
 *
 * Either `message` (a new turn) or `interruptResponses` (resume a paused turn)
 * is set — never both. `conversationId` may be null for inference-only chats
 * that don't persist history; `channelId` is where chunks are delivered.
 */
export interface TurnRequest {
	/** Channel the turn's chunks are delivered on. Defaults to `conversationId` in the easy path. */
	channelId: string;
	/** Persisted conversation this turn belongs to, or null for inference-only chats. */
	conversationId: string | null;
	/** A new user message. Mutually exclusive with `interruptResponses`. */
	message?: string;
	/** Responses that resume a paused (interrupted) turn. Mutually exclusive with `message`. */
	interruptResponses?: InterruptResponse[];
}

/**
 * Tells the chunks of the turn a subscription was opened for from those of other turns. The turns of
 * a conversation share a channel, so a late chunk of an earlier turn can arrive on the subscription
 * of the next one, and an earlier `done` must not end its stream. `createChat` passes it to
 * {@link ChatTransport.subscribe}.
 *
 * A transport applies it to every chunk before anything else, its own end-of-turn detection included:
 * it holds the chunks that arrive until `submitted` settles. When that resolves it drops those that
 * `accepts` refuses, delivers the others in order, and does the same for each chunk that follows. When
 * it rejects it drops them all and ends the stream.
 */
export interface TurnChunkFilter {
	/** Resolves when the backend accepted the turn. Rejects when it refused it, or the chat moved on. */
	submitted: Promise<void>;
	/** Whether to deliver this chunk. Call it once `submitted` has resolved, in order of arrival. */
	accepts(chunk: AgentStreamChunk): boolean;
}

/**
 * An async stream of chunks for one channel. Iterate it with `for await`; it
 * ends when the turn reaches `done`/`error`/`interrupt`. `established` resolves
 * once the consumer is attached (e.g. the WebSocket subscription is confirmed),
 * which is what lets `createChat` guarantee no early chunk is dropped.
 */
export interface ChunkStream extends AsyncIterable<AgentStreamChunk> {
	/**
	 * Resolves when the consumer is attached (subscribe confirmed); rejects if attach fails.
	 * Await it (or attach a `.catch`) before iterating — `createChat` does this internally, but
	 * a caller using the `subscribe()` primitive directly must, or an attach failure surfaces as
	 * an unhandled promise rejection. In realtimeTransport, cancelling before the IO handle is
	 * installed rejects with `AbortError` when it arrives; a failed IO lookup keeps its original error.
	 */
	established: Promise<void>;
	/** Detach the consumer and end the iterator. */
	unsubscribe(): void;
}

/**
 * The seam. A transport turns a runtime's streaming mechanism into two
 * primitives the client API composes.
 */
export interface ChatTransport {
	/**
	 * Attach a consumer to a channel and return its chunk stream. Attaching does
	 * not run a turn — call `run` (or let `createChat.sendMessage` fuse the two).
	 * `observer: true` is a hint that this consumer only watches (never drives).
	 */
	subscribe(
		channelId: string,
		opts?: {
			observer?: boolean;
			/** Called after the transport transparently reconnects and this channel's resubscribe is re-confirmed. */
			onReconnect?: () => void;
			/** Called when the channel's connection is lost ('error' for a drop/reject, 'client' on our own unsubscribe). */
			onDisconnect?: (reason: DisconnectReason) => void;
			/**
			 * Called before EACH reconnect to re-mint a fresh channel descriptor (new connect +
			 * channel token) so the subscription outlives the token TTLs (channel ~1h / connect
			 * ~2h). A pure pass-through: the transport forwards it into the Realtime channel's
			 * subscribe options and the channel invokes it — the transport holds no refresh state.
			 * Omit it and a reconnect replays the original tokens (fine for short turns).
			 */
			refresh?: () => Promise<RealtimeChannelDescriptor>;
			/**
			 * Set when the subscription is for one turn: which chunks to deliver. Absent for a
			 * subscription that follows the channel, such as an observer's: deliver all of them.
			 *
			 * A transport that ignores it keeps working. `createChat` applies the filter as well, so no
			 * chunk of another turn is shown, but if the transport ends the stream on that turn's final
			 * chunk, the chunks that follow are lost and the turn's answer only shows when the
			 * conversation is loaded again.
			 */
			turn?: TurnChunkFilter;
		},
	): ChunkStream;
	/**
	 * Run a turn. Produces chunks on `turn.channelId`; it does NOT return them —
	 * they flow to whoever is subscribed. Resolves once the turn is accepted.
	 *
	 * `dispatchId` is the id the backend gave the turn ({@link AgentStreamChunk.dispatchId}), when
	 * the transport knows it. Without it the chat falls back to telling turns apart by their content.
	 */
	run(turn: TurnRequest): Promise<{ channelId: string; dispatchId?: string }>;
}

/**
 * A minimal single-consumer push queue that adapts a callback source (the
 * Realtime channel's `subscribe(handler)`) into an `AsyncIterable`. Chunks
 * pushed before the consumer pulls are buffered in `queue`; pulls that arrive
 * first park in `pending`. `close()` ends iteration once the buffer drains.
 */
class ChunkQueue implements AsyncIterable<AgentStreamChunk> {
	private queue: AgentStreamChunk[] = [];
	private pending: ((r: IteratorResult<AgentStreamChunk>) => void)[] = [];
	private closed = false;

	push(chunk: AgentStreamChunk): void {
		if (this.closed) return;
		const waiter = this.pending.shift();
		if (waiter) waiter({ value: chunk, done: false });
		else this.queue.push(chunk);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const waiter of this.pending.splice(0)) waiter({ value: undefined, done: true });
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<AgentStreamChunk> {
		while (true) {
			if (this.queue.length) {
				yield this.queue.shift()!;
				continue;
			}
			if (this.closed) return;
			const next = await new Promise<IteratorResult<AgentStreamChunk>>((resolve) => this.pending.push(resolve));
			if (next.done) return;
			yield next.value;
		}
	}
}

/** Chunk types that end a turn — after any of these no more chunks arrive on the channel. */
const TERMINAL_TYPES: ReadonlySet<AgentStreamChunk['type']> = new Set(['done', 'error', 'interrupt']);

/** @internal Whether a chunk ends its turn. */
export function isTerminal(chunk: AgentStreamChunk): boolean {
	return TERMINAL_TYPES.has(chunk.type);
}

/** @internal The `dispatchId` in what the app's method returned: the result of `agent.stream()`, or anything. */
export function dispatchIdOf(result: unknown): string | undefined {
	if (typeof result !== 'object' || result === null || !('dispatchId' in result)) return undefined;
	return typeof result.dispatchId === 'string' && result.dispatchId ? result.dispatchId : undefined;
}

/**
 * The Realtime + Lambda implementation of {@link ChatTransport} — the current
 * runtime's transport. It bridges the Realtime channel's callback `subscribe`
 * into a {@link ChunkStream} and maps `run` onto the app's `sendMessage`/`resume`
 * RPCs (which submit the backend AsyncJob that runs Strands and publishes chunks).
 *
 * This is the one piece of boilerplate an app wires per runtime — ship it as a
 * copy-paste snippet (see README). The `io` callbacks are ordinary RPC calls the
 * app already exposes on its `ApiNamespace`:
 *
 * @example
 * ```typescript
 * const transport = realtimeTransport({
 *   subscribe: async (channelId, handlerOrOptions) => {
 *     const { channel } = await api.agentGetChannel(channelId);
 *     // channel.subscribe is overloaded (bare handler | { onMessage, onReconnect,
 *     // onDisconnect, refresh } options object). Branch on the shape so the options form
 *     // reaches the channel intact — reconnect re-sync only wires up when it does, and the
 *     // channel calls the forwarded `refresh` to re-mint tokens so long turns outlive the
 *     // channel (~1h) / connect (~2h) TTLs — so DON'T unwrap it to a bare handler.
 *     // NOTE: both arms pass the SAME value (`handlerOrOptions`) — the branch is NOT a
 *     // transform, it exists ONLY to pick a distinct overload. The union arg matches
 *     // NEITHER overload, so a single direct `channel.subscribe(handlerOrOptions)` does
 *     // not type-check; narrowing via `typeof` first is required.
 *     return typeof handlerOrOptions === 'function'
 *       ? channel.subscribe(handlerOrOptions)
 *       : channel.subscribe(handlerOrOptions);
 *   },
 *   // agentStream returns the result of agent.stream(): the chat reads its dispatchId.
 *   sendMessage: (channelId, message, conversationId) =>
 *     api.agentStream(message, conversationId ?? undefined, channelId),
 *   // `responses` is InterruptResponse[] (optional `approved`); type your agentResume
 *   // param as InterruptResponse[] to pass through, or map `approved: r.approved ?? false`.
 *   resume: (channelId, responses, conversationId) =>
 *     api.agentResume(channelId, responses, conversationId ?? undefined),
 * });
 * ```
 */
export function realtimeTransport(io: {
	/** Subscribe to a Realtime channel; return the subscription handle (unsubscribe + established). */
	subscribe: (
		channelId: string,
		handlerOrOptions:
			| ((chunk: AgentStreamChunk) => void)
			| {
					onMessage: (chunk: AgentStreamChunk) => void;
					onDisconnect?: (reason: DisconnectReason) => void;
					onReconnect?: () => void;
					refresh?: () => Promise<RealtimeChannelDescriptor>;
			  },
	) => Promise<{ unsubscribe(): void; established: Promise<void> }>;
	/**
	 * Start a new turn — submits the backend job that publishes chunks to `channelId`.
	 *
	 * Return what `agent.stream()` returned (its `dispatchId` is what is read), so the chat can tell
	 * this turn's chunks and messages from those of the other turns of the conversation. A method
	 * that returns nothing works too, with a fallback that can take a late chunk of an earlier turn
	 * that this client did not see end for this turn's.
	 */
	sendMessage: (channelId: string, message: string, conversationId: string | null) => Promise<unknown>;
	/** Resume a paused turn with the user's interrupt responses. A returned `dispatchId` is used like that of `sendMessage`. */
	resume: (channelId: string, responses: InterruptResponse[], conversationId: string | null) => Promise<unknown>;
}): ChatTransport {
	return {
		// `opts.observer` is part of the seam but advisory here: a Realtime channel
		// handle is subscribe-only, so there's no delivery difference to apply.
		subscribe(
			channelId: string,
			opts?: {
				observer?: boolean;
				onReconnect?: () => void;
				onDisconnect?: (reason: DisconnectReason) => void;
				refresh?: () => Promise<RealtimeChannelDescriptor>;
				turn?: TurnChunkFilter;
			},
		): ChunkStream {
			const q = new ChunkQueue();
			const { turn } = opts ?? {};
			// Remember cancellation even before IO hands us a handle. A cancelled stream never owns one.
			let subscription: 'attaching' | 'cancelled' | { unsubscribe(): void } = 'attaching';

			// The push handler feeds the queue; it is `onMessage` in either shape.
			const deliver = (chunk: AgentStreamChunk) => {
				// First of all: another turn's final chunk must not end this one's stream.
				if (turn && !turn.accepts(chunk)) return;
				q.push(chunk);
				if (isTerminal(chunk)) q.close();
			};
			// Chunks wait here while it is not known which are the turn's (see TurnChunkFilter).
			let held: AgentStreamChunk[] | null = turn ? [] : null;
			const onMessage = (chunk: AgentStreamChunk) => {
				if (held) held.push(chunk);
				else deliver(chunk);
			};
			turn?.submitted.then(
				() => {
					const early = held ?? [];
					held = null;
					for (const chunk of early) deliver(chunk);
				},
				() => {
					held = null;
					q.close();
				},
			);

			// When the caller wants reconnect/disconnect signals, or supplies a `refresh` to
			// re-mint tokens on reconnect, forward a PLAIN options object (NOT a callable-with-
			// props): the hydrated bb-realtime channel resolves `typeof handlerOrOptions ===
			// 'function'` FIRST, so a hybrid callable would be treated as a bare handler and its
			// onReconnect/onDisconnect/refresh silently dropped. `refresh` is a pure pass-through
			// — the channel invokes it before each reconnect; the transport keeps no state.
			// With no such opts, pass the bare handler so the simple path is unchanged.
			const subscribeArg =
				opts?.onReconnect || opts?.onDisconnect || opts?.refresh
					? {
							onMessage,
							onReconnect: opts?.onReconnect,
							onDisconnect: opts?.onDisconnect,
							refresh: opts?.refresh,
						}
					: onMessage;

			// Attach immediately so chunks published after this point are captured;
			// `established` surfaces the subscription-confirmed signal to the caller.
			const established = io
				.subscribe(channelId, subscribeArg)
				.then((sub) => {
					if (subscription === 'cancelled') {
						// We won't adopt this confirmation. Observe a possible late rejection, but don't wait for it.
						void sub.established.catch(() => {});
						sub.unsubscribe();
						throw new DOMException('Subscription cancelled before attach completed', 'AbortError');
					}
					subscription = sub;
					return sub.established;
				})
				.catch((err) => {
					// Attach failed — close the queue so the iterator ends instead of hanging.
					q.close();
					throw err;
				});

			return {
				established,
				unsubscribe() {
					const owned = subscription;
					subscription = 'cancelled';
					q.close();
					if (typeof owned === 'object') owned.unsubscribe();
				},
				[Symbol.asyncIterator]: () => q[Symbol.asyncIterator](),
			};
		},

		async run(turn: TurnRequest): Promise<{ channelId: string; dispatchId?: string }> {
			const result = turn.interruptResponses?.length
				? await io.resume(turn.channelId, turn.interruptResponses, turn.conversationId)
				: await io.sendMessage(turn.channelId, turn.message ?? '', turn.conversationId);
			const dispatchId = dispatchIdOf(result);
			return { channelId: turn.channelId, ...(dispatchId && { dispatchId }) };
		},
	};
}

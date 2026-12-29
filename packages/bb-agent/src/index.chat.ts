// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * createChat() — the compute-agnostic client-facing chat API.
 *
 * The common case (one user, one conversation, stream the reply) is **one call**:
 *
 * ```typescript
 * const chat = createChat({ transport, api: { ...conversationCRUD } });
 * await chat.sendMessage('Hello');
 * ```
 *
 * `sendMessage` fuses *subscribe* + *run* (§3 primitives) into a single call, so
 * the consumer is attached for the whole turn by construction — the
 * subscribe-before-send race can't surface. The same call resumes a paused turn:
 * `sendMessage({ interruptResponses })`.
 *
 * The easy default is sugar over the flexible primitives, never a parallel API —
 * `run()` (produce only) and `subscribe()` (consume only) are exposed for the
 * power cases (fan-out, observer-only attach, decoupled produce/consume).
 *
 * The ONE variable piece is the {@link ChatTransport} (`transport`), which hides
 * the runtime. `api` is the ordinary conversation CRUD (create/load/interrupts),
 * unchanged across runtimes. Framework-agnostic — no React, drive the UI from the
 * `on*` callbacks.
 */

import { type ChatSession, OpenSession, type Turn } from './chat-session.js';
import { AgentErrors, blocksAgentError } from './errors.js';
import { type Operation, step } from './lifetime.js';
import { type ChatTransport, type ChunkStream, dispatchIdOf, type RealtimeChannelDescriptor } from './transport.js';
import type { AgentStreamChunk, InterruptResponse, JSONValue } from './types.js';

export type {
	ChatTransport,
	ChunkStream,
	RealtimeChannelDescriptor,
	TurnChunkFilter,
	TurnRequest,
} from './transport.js';
export { realtimeTransport } from './transport.js';
export type { AgentStreamChunk } from './types.js';

/** Typed metadata carried by an `approval` message — the recorded decision for a
 * resumed interrupt. All fields optional: a message records only what was set. */
export interface ApprovalMetadata {
	approved?: boolean;
	trust?: boolean;
	toolName?: string;
	/** The tool input the decision applied to (audit-only), coerced to a JSON value. */
	input?: JSONValue;
}

/**
 * A message in the conversation (for UI rendering), as a discriminated union on
 * `role`. Narrowing on `role === 'approval'` types `metadata` as {@link ApprovalMetadata}
 * — so a consumer reads `m.metadata?.approved` with no cast — while a plain
 * user/assistant message carries free-form JSON metadata.
 */
export type ChatMessage =
	| { id: string; role: 'user' | 'assistant'; content: string; metadata?: Record<string, JSONValue> }
	| { id: string; role: 'approval'; content: string; metadata?: ApprovalMetadata };

/** Conversation CRUD — plain request/response RPC to the backend, the same across every runtime. */
export interface ChatConversationApi {
	/** Create a new conversation and return its id. Called lazily on the first turn of a fresh chat. */
	createConversation(): Promise<{ conversationId: string }>;
	/** Load a conversation's message history for rendering. `metadata` is `unknown`:
	 * pass your backend's message metadata straight through — no per-call mapping or
	 * adapter. createChat narrows it internally when rendering an approval message.
	 * Pass `dispatchId` and `resumedInterruptIds` through too: they say which turn wrote a message,
	 * so a reconnect can tell whether the turn in flight has finished. */
	getConversation(id: string): Promise<{
		messages: {
			role: string;
			content: string;
			metadata?: unknown;
			dispatchId?: string;
			resumedInterruptIds?: string[];
		}[];
	}>;
	/**
	 * Check whether a conversation has unanswered interrupts (e.g. the user left
	 * mid-approval). This mirrors the backend RPC, so each interrupt carries `id` —
	 * the same field `agentGetPendingInterrupts` returns, so your adapter is a
	 * straight passthrough with no mapping. createChat maps `id` to `interruptId`
	 * internally before it reaches `onInterrupt`, so everything YOU read (`onInterrupt`)
	 * and write (`InterruptResponse`) is uniformly `interruptId` — the `id` here never
	 * surfaces to your consumer code.
	 */
	getPendingInterrupts?(
		conversationId: string,
	): Promise<{ interrupts: { id: string; name: string; reason?: unknown }[] }>;
}

/** Options for {@link createChat}. */
export interface CreateChatOptions {
	/** The transport — the one runtime-specific piece. Configure it once (e.g. `realtimeTransport(...)`). */
	transport: ChatTransport;
	/** Conversation CRUD. Unchanged across runtimes. */
	api: ChatConversationApi;
	/**
	 * Optional callback that re-mints a fresh channel descriptor (new connect + channel
	 * token) so a long turn's subscription outlives the token TTLs (channel ~1h / connect
	 * ~2h). Pure pass-through: createChat holds NO refresh state — it binds this to the
	 * CURRENT channel at the subscribe call site and forwards the bound zero-arg form to
	 * the transport, and the Realtime channel invokes it before EACH reconnect (never on
	 * the initial subscribe). Receives the resolved `channelId` so it re-mints for the
	 * channel actually in use — which changes across lazy createConversation, loadConversation,
	 * and newConversation — rather than a channel captured once at construction.
	 *
	 * **Contract.** This must resolve to the RAW channel descriptor (the wire object with
	 * `__blocks`/token fields), NOT a hydrated channel client. To produce one:
	 * 1. The app exposes a server method that returns the channel's `toJSON()` descriptor
	 *    with the `__blocks` discriminant stripped, so the response middleware does not
	 *    hydrate it on the way back to the client.
	 * 2. This callback re-adds `__blocks: 'realtime/channel'` to the returned object so it
	 *    is a valid descriptor the transport can reopen with.
	 * 3. That server method re-issues a connect + channel token, so it MUST apply the SAME
	 *    authorization as the method that issued the original channel — it is a
	 *    credential-issuing endpoint and must be gated like the original.
	 *
	 * For example, with the test app's example server method `agentGetRawDescriptor`:
	 * `async (channelId) => ({ ...(await api.agentGetRawDescriptor(channelId)), __blocks: 'realtime/channel' })`.
	 * When omitted, a reconnect replays the original tokens (fine for short turns), so
	 * existing callers are unaffected.
	 */
	refresh?: (channelId: string) => Promise<RealtimeChannelDescriptor>;
	/** Called whenever the message list changes. */
	onMessagesChange?: (messages: ChatMessage[]) => void;
	/** Called whenever loading state changes. */
	onLoadingChange?: (isLoading: boolean) => void;
	/** Called on each streaming chunk. */
	onChunk?: (chunk: AgentStreamChunk) => void;
	/**
	 * Called when the agent encounters an error. `error` is the message; `cause` is the
	 * original error object when the failure was a rejected attach/run (undefined for a
	 * stream `error` chunk, which carries only a message), so a call site can
	 * `isBlocksError(cause, ...)` to branch on error type. An `error` chunk the server
	 * classified (e.g. a Bedrock model the account cannot invoke) does carry a `cause`:
	 * the branded error it maps to, such as `AgentErrors.ModelUnavailable`.
	 */
	onError?: (error: string, cause?: unknown) => void;
	/** Called when the agent pauses for human approval. Continue with `sendMessage({ interruptResponses })`.
	 *  Each interrupt's `interruptId` is the same field you pass back in `InterruptResponse` — no remap. */
	onInterrupt?: (interrupts: { interruptId: string; name: string; reason?: unknown }[]) => void;
}

/** A message to start a turn, or the interrupt responses that resume a paused one. */
export type SendInput = string | { interruptResponses: InterruptResponse[] };

/** Returned by {@link createChat}. */
export interface ChatController {
	/**
	 * Drive the current turn — start a new message OR resume a paused one. Fuses
	 * subscribe + run (no race). Resolves `true` when the turn was accepted, `false`
	 * when it was dropped because a turn is already in flight (so the caller can tell
	 * "sent" from "ignored" without pre-checking {@link isLoading}).
	 */
	sendMessage(input: SendInput): Promise<boolean>;
	/**
	 * Primitive: run a turn (produce only; chunks go to subscribers). Lazily creates the conversation if new.
	 * `dispatchId` is the turn's id, when the transport knows it: its chunks carry it.
	 */
	run(input: SendInput): Promise<{ channelId: string; dispatchId?: string }>;
	/**
	 * Primitive: attach a consumer to a channel (the current one, or a shared/observed id).
	 * On an inference-only chat the live channel is internal (a random UUID, not the null
	 * `conversationId`), so pass an explicit `channelId` — the id returned by `run()` — rather
	 * than relying on the current-channel fallback.
	 */
	subscribe(opts?: { channelId?: string; observer?: boolean }): ChunkStream;
	/**
	 * Start a fresh conversation — the next turn lazily creates one.
	 *
	 * A turn still in flight is abandoned: `isLoading()` is `false` when this returns, so the
	 * next `sendMessage` is accepted, and the abandoned turn no longer changes the messages,
	 * the conversation id or `loading`, and fires no callbacks. A turn that was not submitted
	 * yet is not submitted, and the `sendMessage` call that was starting it resolves `true`;
	 * a turn the backend already accepted keeps running there.
	 */
	newConversation(): void;
	/**
	 * Switch to an existing conversation and load its history.
	 *
	 * A turn in flight in another conversation is abandoned, as by {@link newConversation}. Until
	 * the history arrives {@link getMessages} still returns the messages shown before, and
	 * `onMessagesChange` is not called. When `loadConversation`, `newConversation` or `destroy` is
	 * called before this load finishes, its results are dropped and its promise resolves at once.
	 *
	 * Loading the conversation that is already open reloads it. A turn in flight in it keeps
	 * running: its messages stay in view after the history, and `loading` does not change.
	 */
	loadConversation(conversationId: string): Promise<void>;
	/** Current rendered messages, for the UI. */
	getMessages(): ChatMessage[];
	/** Whether a turn is currently in flight. */
	isLoading(): boolean;
	/** Current conversation id (null until the first turn). */
	getConversationId(): string | null;
	/**
	 * Cancel any in-flight turn subscription.
	 *
	 * No callback fires after this returns, and the chat can't be used again: `sendMessage` resolves
	 * `false` and the other methods that open a conversation do nothing. A turn that `sendMessage`
	 * was still starting is not submitted, and that call resolves `true`. A turn the backend already
	 * accepted keeps running there.
	 */
	destroy(): void;
}

/**
 * Create a chat controller for driving agent conversations over a {@link ChatTransport}.
 *
 * @example One call to stream a reply
 * ```typescript
 * const chat = createChat({
 *   transport,                                   // realtimeTransport(...) — the seam
 *   api: {
 *     createConversation:   () => api.agentCreateConversationId(),
 *     getConversation:      (id) => api.agentGetConversation(id),
 *     getPendingInterrupts: (id) => api.agentGetPendingInterrupts(id),
 *   },
 *   onMessagesChange: (msgs) => render(msgs),
 *   onInterrupt: async (interrupts) => {
 *     const decisions = await promptUser(interrupts);
 *     await chat.sendMessage({ interruptResponses: decisions }); // same call resumes
 *   },
 * });
 *
 * await chat.sendMessage('Plan our offsite');
 * ```
 */
export function createChat(options: CreateChatOptions): ChatController {
	const { transport, api } = options;
	const open = new OpenSession(api, {
		onMessagesChange: (messages) => options.onMessagesChange?.(messages),
		onLoadingChange: (isLoading) => options.onLoadingChange?.(isLoading),
		onChunk: (chunk) => options.onChunk?.(chunk),
		onError: (message, { classified, thrown }) => options.onError?.(message, classified ?? thrown),
		// The backend calls it `id`; expose it as `interruptId` so it matches the
		// field the caller passes back in InterruptResponse (no remap at the call site).
		onInterrupt: (interrupts) =>
			options.onInterrupt?.(interrupts.map((i) => ({ interruptId: i.id, name: i.name, reason: i.reason }))),
	});

	/** Subscribe to the turn's channel. The stream belongs to the turn and closes with it. */
	function attach(session: ChatSession, turn: Turn, channelId: string): ChunkStream {
		const { refresh } = options;
		const stream = transport.subscribe(channelId, {
			onReconnect: turn.whileOpen(() => session.resync(turn)),
			onDisconnect: turn.whileOpen((reason) => session.connectionLost(turn, reason)),
			// Pure pass-through: the transport/channel invokes this before each reconnect to
			// re-mint fresh tokens so long turns outlive the channel (~1h) / connect (~2h)
			// TTLs. createChat holds no refresh state; it binds the consumer's channel-aware
			// callback to THIS turn's resolved channelId (closed over here, where the channel
			// is known) and forwards the zero-arg bound form. undefined leaves reconnect
			// replaying the original tokens.
			refresh: refresh && (() => refresh(channelId)),
			turn: session.filterFor(turn),
		});
		turn.onClose(() => stream.unsubscribe());
		return stream;
	}

	/** Subscribe fresh, await confirmation, then run — the fused ordering that removes the race. */
	function* start(session: ChatSession, turn: Turn, input: SendInput): Operation<void> {
		let stream: ChunkStream;
		let result: unknown;
		try {
			const conversationId = yield* session.ensureConversation(() => api.createConversation());
			const channelId = session.channelFor(typeof input === 'string' ? input : input.interruptResponses);
			// Attach the consumer BEFORE running — no early chunk can be dropped.
			stream = yield* step(async () => {
				const attached = attach(session, turn, channelId);
				await attached.established;
				return attached;
			});
			result = yield* step(() =>
				transport.run(
					typeof input === 'string'
						? { channelId, conversationId, message: input }
						: { channelId, conversationId, interruptResponses: input.interruptResponses },
				),
			);
		} catch (err) {
			session.sendFailed(turn, err);
			turn.close();
			return;
		}
		session.submitted(turn, dispatchIdOf(result));
		// Consume in the background: the send is done once the turn is accepted.
		void turn.run(() => consume(session, turn, stream));
	}

	/** Apply the turn's chunks until its stream ends, on done/error/interrupt. */
	function* consume(session: ChatSession, turn: Turn, stream: ChunkStream): Operation<void> {
		let failure: { thrown: unknown } | undefined;
		try {
			const chunks = stream[Symbol.asyncIterator]();
			while (true) {
				const next = yield* step(() => chunks.next());
				if (next.done) break;
				session.receive(turn, next.value);
			}
		} catch (thrown) {
			failure = { thrown };
		}
		session.streamEnded(turn, failure);
		// Tear down the underlying subscription (e.g. the WebSocket) when the
		// turn ends — otherwise resuming on the same channel would re-subscribe
		// over a still-open subscription and never see a fresh confirmation.
		turn.close();
	}

	return {
		async sendMessage(input: SendInput) {
			const session = open.current;
			if (session.closed || session.loading) return false;
			const turn = session.begin(typeof input === 'string' ? input : input.interruptResponses);
			await turn.run(() => start(session, turn, input));
			return true;
		},

		// run() deliberately has NO `if (loading) return` guard (unlike sendMessage): its contract is
		// to return a channelId, so there is no coherent early-return value. It starts no turn of the
		// session, because its chunks go to whoever subscribed and not to the callbacks.
		async run(input: SendInput): Promise<{ channelId: string; dispatchId?: string }> {
			const session = open.current;
			if (!session.conversationId) session.adopt(await api.createConversation());
			const id = session.conversationId;
			// Persisted chat → conversationId; inference-only → a fresh channel per call, which is not
			// the one sendMessage resumes on. Resume an inference-only turn through the same entry point
			// that started it.
			const channelId = id ?? crypto.randomUUID();
			if (typeof input === 'string') {
				return transport.run({ channelId, conversationId: id, message: input });
			}
			return transport.run({ channelId, conversationId: id, interruptResponses: input.interruptResponses });
		},

		subscribe(opts?: { channelId?: string; observer?: boolean }): ChunkStream {
			const channelId = opts?.channelId ?? open.current.conversationId;
			if (!channelId)
				throw blocksAgentError(
					AgentErrors.InvalidUsage,
					'subscribe() needs a channelId — start a conversation first or pass one explicitly.',
				);
			return transport.subscribe(channelId, opts?.observer ? { observer: true } : undefined);
		},

		newConversation: () => open.startNew(),
		loadConversation: (id: string) => open.load(id),
		getMessages: () => open.current.messages,
		isLoading: () => open.current.loading,
		getConversationId: () => open.current.conversationId,
		destroy: () => open.destroy(),
	};
}

// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Client hooks for Agent BB.
 *
 * useChat() provides state management for agent conversations.
 * Works with any framework — not React-specific (no JSX, no React imports).
 *
 * Flow:
 * 1. Subscribe to Realtime channel + await established
 * 2. Load existing history from DB
 * 3. Show history — any in-flight chunks are caught by the subscription
 * 4. User sends message — chunks arrive via the already-open subscription
 */

import type { DisconnectReason, RealtimeChannelDescriptor } from '@aws-cdk-blocks/bb-realtime';
import { type ChatSession, OpenSession } from './chat-session.js';
import type { ChatMessage } from './index.chat.js';
import { type Lifetime, type Operation, step } from './lifetime.js';
import { dispatchIdOf } from './transport.js';
import type { AgentStreamChunk, InterruptResponse } from './types.js';

/**
 * `ChatMessage` is a message in the conversation (for UI rendering).
 *
 * Re-exported from the canonical definition so `/client` consumers get the SAME
 * discriminated union createChat uses: narrowing on `role === 'approval'` types
 * `metadata` as {@link ApprovalMetadata}, so `m.metadata?.approved` is typed with
 * no cast. (Previously `/client` shipped a flat duplicate whose `metadata` was
 * `Record<string, any>`, silently shadowing the union — this re-export removes that.)
 */
export type {
	ApprovalMetadata,
	ChatController,
	ChatConversationApi,
	ChatMessage,
	ChatTransport,
	ChunkStream,
	CreateChatOptions,
	SendInput,
	TurnChunkFilter,
	TurnRequest,
} from './index.chat.js';

// The compute-agnostic client API. Prefer these over useChat() — see createChat().
export {
	createChat,
	realtimeTransport,
} from './index.chat.js';
/** Re-exported so customers can type conversation `metadata` (and other JSON payloads) on the client. */
export type { AgentStreamChunk, JSONValue } from './types.js';

/** Handler invoked for each streaming chunk delivered over the Realtime channel. */
export type ChatChunkHandler = (chunk: AgentStreamChunk) => void;

/**
 * The wire format an app's `subscribe` adapter hands to `channel.subscribe(...)` to
 * hydrate a live channel. Kept as a bb-agent-facing alias of bb-realtime's
 * `RealtimeChannelDescriptor` so existing consumers can keep naming `ChatChannelDescriptor`,
 * and so a `refresh` typed against it is the exact type bb-realtime's `SubscribeOptions.refresh`
 * expects.
 */
export type ChatChannelDescriptor = RealtimeChannelDescriptor;

/**
 * Options form accepted by {@link UseChatOptions.subscribe}.
 *
 * Mirrors bb-realtime's `SubscribeOptions` shape so an app's `subscribe` adapter can
 * forward this object straight to `channel.subscribe(...)`. useChat passes this object
 * (rather than a bare handler) so it can react to a mid-turn transport disconnect and,
 * on reconnect, re-sync authoritative state from the DB — the correctness backstop for
 * chunks lost while the socket was down.
 */
export interface ChatSubscribeOptions {
	/** Called for each incoming chunk (the streaming handler). */
	onMessage: ChatChunkHandler;
	/**
	 * Called when the connection is lost for any reason (including a client-initiated
	 * `unsubscribe()`). Optional — useChat does not require it, but forwards it so an
	 * adapter can surface drops.
	 */
	onDisconnect?: (reason: DisconnectReason) => void;
	/**
	 * Called after the transport transparently reconnects and this channel has been
	 * resubscribed. useChat uses this to re-sync from the DB (see {@link UseChatOptions.subscribe}).
	 */
	onReconnect?: () => void;
	/**
	 * Called before each reconnect to obtain a freshly-minted channel descriptor (new
	 * connect + channel token) so the subscription can outlive the token TTLs (channel
	 * ~1h / connect ~2h). Mirrors bb-realtime's `SubscribeOptions.refresh` and stays
	 * zero-arg because the channel is fixed per subscription here. useChat binds
	 * {@link UseChatOptions.refresh} to the resolved channelId and forwards the bound
	 * zero-arg form here; the transport calls it on reconnect only (never on the initial
	 * subscribe) and simply does not use it when undefined.
	 */
	refresh?: () => Promise<ChatChannelDescriptor>;
}

/** Options for creating a chat instance. */
export interface UseChatOptions {
	api: {
		/** Return what `agent.stream()` returned: its `dispatchId` tells this turn's chunks from an earlier turn's. */
		sendMessage(conversationId: string, message: string, channelId: string): Promise<unknown>;
		createConversation(): Promise<{ conversationId: string }>;
		getConversation(id: string): Promise<{
			messages: {
				role: string;
				content: string;
				metadata?: unknown;
				dispatchId?: string;
				resumedInterruptIds?: string[];
			}[];
		}>;
		resume?(
			channelId: string,
			responses: Array<{
				interruptId: string;
				approved: boolean;
				trust?: boolean;
				toolName?: string;
				input?: any;
			}>,
			conversationId?: string,
		): Promise<unknown>;
		getPendingInterrupts?(
			conversationId: string,
		): Promise<{ interrupts: Array<{ id: string; name: string; reason?: any }> }>;
	};
	/**
	 * Subscribe to a Realtime channel. Called with the channel id and either a bare
	 * chunk handler or a {@link ChatSubscribeOptions} object — useChat always passes the
	 * options object so it can react to disconnect/reconnect, but the bare-handler form
	 * is still accepted for backward compatibility. Adapters typically forward the second
	 * argument straight to `channel.subscribe(...)`, which accepts both shapes.
	 *
	 * Must return an object with:
	 * - unsubscribe(): stop receiving messages
	 * - established: Promise that resolves when the WS subscription is confirmed
	 */
	subscribe: (
		channelId: string,
		handlerOrOptions: ChatChunkHandler | ChatSubscribeOptions,
	) => Promise<{ unsubscribe(): void; established: Promise<void> }>;
	/**
	 * Optional consumer-supplied callback to re-mint a fresh channel descriptor when the
	 * Realtime transport reconnects. useChat only holds the channelId (== conversationId)
	 * plus your `subscribe` adapter; the channel descriptor is minted INSIDE that adapter
	 * (via your raw-descriptor server method — see the Contract below), which useChat cannot
	 * reach — so it cannot self-mint.
	 * Provide this and useChat binds it to the CURRENT channel at the subscribe call site
	 * and forwards the bound zero-arg form to the subscription (as `refresh`) so long turns
	 * survive the channel (~1h) / connect (~2h) token TTLs: a reconnect mints fresh tokens
	 * instead of replaying expired ones. Receives the resolved `channelId` so it re-mints for
	 * the channel actually in use (which changes across loadConversation), not one captured
	 * once at construction.
	 *
	 * Contract: this MUST resolve to the RAW channel descriptor (the wire object with
	 * `__blocks`/token fields), NOT a hydrated channel client. To produce one: the app
	 * exposes a server method that returns the channel's `toJSON()` descriptor with the
	 * `__blocks` discriminant stripped (so the response middleware does not hydrate it on
	 * the way back); this callback re-adds `__blocks: 'realtime/channel'`. That server
	 * method re-issues a connect + channel token, so it MUST apply the SAME authorization
	 * as the method that issued the original channel — it is a credential-issuing endpoint
	 * and must be gated like the original. For example, with the test app's example server
	 * method `agentGetRawDescriptor`:
	 * `async (channelId) => ({ ...(await api.agentGetRawDescriptor(channelId)), __blocks: 'realtime/channel' })`.
	 * When omitted, a reconnect replays the original tokens (fine for short turns).
	 */
	refresh?: (channelId: string) => Promise<ChatChannelDescriptor>;
	/** Called whenever the message list changes. */
	onMessagesChange?: (messages: ChatMessage[]) => void;
	/** Called whenever loading state changes. */
	onLoadingChange?: (isLoading: boolean) => void;
	/** Called on each streaming chunk. */
	onChunk?: (chunk: AgentStreamChunk) => void;
	/**
	 * Called when the agent encounters an error. `error` is the message. `cause` is set when
	 * the server classified an `error` chunk (e.g. a Bedrock model the account cannot invoke):
	 * it is the branded error the chunk maps to, such as `AgentErrors.ModelUnavailable`, so a
	 * call site can `isBlocksError(cause, ...)` to branch on error type. Otherwise undefined.
	 */
	onError?: (error: string, cause?: unknown) => void;
	/** Called when the agent needs human approval before continuing. The same interrupt may be surfaced more than once — on the initial `loadConversation` and again on a reconnect re-sync — so handlers should key/dedupe by interrupt `id`. */
	onInterrupt?: (interrupts: Array<{ id: string; name: string; reason?: any }>) => void;
}

/** Returned by useChat(). */
export interface ChatInstance {
	/** Send a message. Creates a conversation and subscribes if needed. */
	sendMessage(text: string): Promise<void>;
	/** Respond to an interrupt (tool approval). Resumes the agent. */
	respondToInterrupt(
		responses: Array<{ interruptId: string; approved: boolean; trust?: boolean; toolName?: string; input?: any }>,
	): Promise<void>;
	/** Current messages. */
	getMessages(): ChatMessage[];
	/** Whether the agent is currently responding. */
	isLoading(): boolean;
	/** Current conversation ID (null until first message). */
	getConversationId(): string | null;
	/**
	 * Open a conversation: subscribe to Realtime, then load history.
	 *
	 * When `loadConversation` or `destroy` is called before this finishes, its results are dropped,
	 * the subscription it opened is closed and its promise resolves at once. Loading another
	 * conversation abandons a turn in flight; loading the one that is open keeps it running.
	 */
	loadConversation(conversationId: string): Promise<void>;
	/** Clean up the active subscription. No callback fires afterwards, and the chat can't be used again. */
	destroy(): void;
}

/**
 * Create a chat instance for managing agent conversations.
 *
 * @deprecated Prefer {@link createChat}, which is compute-agnostic and takes a
 * single `transport` instead of a hand-written `subscribe` callback. `useChat`
 * couples call sites to the Realtime channel mechanism and requires the app to
 * assemble the `api` adapter + `subscribe` bridge by hand. `createChat` fuses
 * subscribe + run so the subscribe-before-send race can't surface. This remains
 * for backward compatibility and is unchanged.
 *
 * @example
 * ```typescript
 * const chat = useChat({
 *   api: {
 *     sendMessage: (convId, msg, chId) => api.agentStream(msg, convId, chId),
 *     createConversation: () => api.agentCreateConversationId(),
 *     getConversation: (id) => api.agentGetConversation(id),
 *   },
 *   subscribe: async (channelId, sub) => {
 *     const result = await api.agentGetChannel(channelId);
 *     // `sub` is a ChatSubscribeOptions object (onMessage/onReconnect/onDisconnect/refresh);
 *     // channel.subscribe accepts it directly and wires reconnect handling — including
 *     // calling sub.refresh to re-mint fresh tokens before each reconnect — for us.
 *     return result.channel.subscribe(sub);
 *   },
 *   // Re-mint a fresh channel descriptor on reconnect so long turns outlive the channel
 *   // (~1h) / connect (~2h) token TTLs. useChat binds this to the current channelId and
 *   // forwards the bound zero-arg form to the subscription as sub.refresh.
 *   // Must resolve to the RAW descriptor (wire object with token fields), not a hydrated
 *   // channel: the app's server method returns channel.toJSON() with __blocks stripped and
 *   // this callback re-adds it. That method re-issues tokens, so gate it with the SAME
 *   // authorization as the method that issued the original channel. `agentGetRawDescriptor`
 *   // here is the test app's example server method.
 *   refresh: async (channelId) => ({ ...(await api.agentGetRawDescriptor(channelId)), __blocks: 'realtime/channel' }),
 *   onMessagesChange: (msgs) => renderMessages(msgs),
 *   onLoadingChange: (loading) => updateSpinner(loading),
 * });
 *
 * await chat.loadConversation('conv-123');
 * await chat.sendMessage('Hello!');
 * ```
 */
export function useChat(options: UseChatOptions): ChatInstance {
	const { api } = options;
	const open = new OpenSession(api, {
		onMessagesChange: (messages) => options.onMessagesChange?.(messages),
		onLoadingChange: (isLoading) => options.onLoadingChange?.(isLoading),
		onChunk: (chunk) => options.onChunk?.(chunk),
		onError: (message, { classified }) => options.onError?.(message, classified),
		onInterrupt: (interrupts) => options.onInterrupt?.(interrupts),
	});

	/**
	 * A session's subscription to its channel, opened once and kept from turn to turn. `confirmed`
	 * settles when the subscription is confirmed or closed.
	 */
	type Subscription = { lifetime: Lifetime; confirmed: Promise<void>; isConfirmed: boolean };
	const subscriptions = new WeakMap<ChatSession, Subscription>();

	/** Subscribe to the session's channel, in place of the subscription it has. */
	function subscribe(session: ChatSession, channelId: string): Promise<void> {
		subscriptions.get(session)?.lifetime.close();
		const lifetime = session.child();
		const confirmed = lifetime
			.run(() => confirm(session, lifetime, channelId))
			.then(() => {
				subscription.isConfirmed = true;
			});
		const subscription: Subscription = { lifetime, confirmed, isConfirmed: false };
		subscriptions.set(session, subscription);
		// The caller reports the failure; the next send or load subscribes again.
		confirmed.catch(() => {
			lifetime.close();
			if (subscriptions.get(session)?.lifetime === lifetime) subscriptions.delete(session);
		});
		return confirmed;
	}

	/** Open a subscription and wait for WS confirmation. Retries once, with a fresh token, when that is refused. */
	function* confirm(session: ChatSession, owner: Lifetime, channelId: string): Operation<void> {
		const attempt = owner.child();
		const sub = yield* step(() => openSubscription(session, attempt, channelId));
		try {
			yield* step(() => sub.established);
		} catch (err) {
			console.warn('Subscription failed, retrying with fresh token:', err);
			attempt.close();
			const retry = yield* step(() => openSubscription(session, owner, channelId));
			yield* step(() => retry.established);
		}
	}

	/** Ask the app for a subscription that `owner` closes, also when it only arrives after that. */
	function openSubscription(session: ChatSession, owner: Lifetime, channelId: string) {
		const { refresh } = options;
		// Pass a plain options object (NOT a callable-with-props). Both bb-realtime
		// middlewares resolve subscribe with `typeof handlerOrOptions === 'function'`
		// FIRST — a function is treated as a bare handler and its onMessage/onReconnect/
		// onDisconnect/refresh properties are never read. A hybrid callable would therefore
		// silently drop them, making the reconnect re-sync + failsafe + token refresh dead
		// on the real transport. The options object hits the transport's object branch.
		const subscribeArg: ChatSubscribeOptions = {
			onMessage: owner.whileOpen((chunk) => session.receive(session.turn, chunk)),
			onReconnect: owner.whileOpen(() => session.resync(session.turn)),
			onDisconnect: owner.whileOpen((reason) => session.connectionLost(session.turn, reason)),
			// Bind the consumer-supplied re-mint callback to THIS channelId (where the channel
			// is known) and forward the zero-arg bound form. The channel changes across
			// loadConversation / first-send createConversation, so binding here — not at
			// construction — re-mints for the channel actually in use. When undefined the
			// transport simply replays the original tokens on reconnect (back-compat).
			refresh: refresh && (() => refresh(channelId)),
		};
		return owner.own(options.subscribe(channelId, subscribeArg), (sub) => {
			// Nobody may be waiting for the confirmation any more; closing can reject it.
			sub.established.catch(() => {});
			sub.unsubscribe();
		});
	}

	/** Send a message, on a conversation and a subscription that are created when missing. */
	function* send(session: ChatSession, text: string): Operation<void> {
		const conversationId = yield* session.ensureConversation(() => api.createConversation());
		if (!conversationId) throw new Error('createConversation() returned no conversationId');
		// A reload can replace the subscription while this waits for it: wait for the new one then.
		let subscription: Subscription | undefined;
		while (!subscription || subscription.lifetime.closed) {
			if (!subscriptions.has(session)) void subscribe(session, conversationId);
			subscription = subscriptions.get(session);
			// Without a wait, the turn starts before sendMessage() returns, so a second call is refused.
			if (!subscription?.isConfirmed) yield* step(() => subscription?.confirmed);
		}
		yield* step(() => submit(session, text, () => api.sendMessage(conversationId, text, conversationId)));
	}

	/** Start the turn and send it. Its chunks arrive on the subscription that is already open. */
	async function submit(
		session: ChatSession,
		input: string | InterruptResponse[],
		call: () => Promise<unknown>,
	): Promise<void> {
		const turn = session.begin(input);
		await turn.run(function* () {
			let result: unknown;
			try {
				result = yield* step(call);
			} catch (err) {
				session.sendFailed(turn, err);
				return;
			}
			session.submitted(turn, dispatchIdOf(result));
		});
	}

	return {
		async sendMessage(text: string) {
			const session = open.current;
			if (session.closed || session.loading) return;
			await session.run(() => send(session, text));
		},

		async respondToInterrupt(responses) {
			const session = open.current;
			if (session.closed || session.loading) return;
			const { conversationId } = session;
			if (!conversationId) throw new Error('No active conversation');
			// Throw before the turn starts: an unconfigured call must not leave the spinner on or an
			// empty assistant message behind.
			const resume = api.resume?.bind(api);
			if (!resume) throw new Error('respondToInterrupt requires api.resume to be configured');
			await submit(session, responses, () => resume(conversationId, responses, conversationId));
		},

		getMessages: () => open.current.messages,
		isLoading: () => open.current.loading,
		getConversationId: () => open.current.conversationId,
		// Subscribe FIRST, to catch the chunks of a turn in flight, THEN load the history.
		// TODO: buffer chunks received between subscribe and history load, then deduplicate/merge
		loadConversation: (id: string) => open.load(id, (session) => subscribe(session, id)),
		destroy: () => open.destroy(),
	};
}

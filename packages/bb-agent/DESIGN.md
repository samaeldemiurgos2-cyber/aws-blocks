# Agent — Design

Design document for the Agent Building Block. For usage, see [README.md](./README.md).

**Package:** `@aws-cdk-blocks/bb-agent`
**Type:** Composite (uses KVStore, Realtime, FileBucket internally) + an AgentCore Runtime
**AWS Services:** Bedrock AgentCore Runtime, Bedrock, DynamoDB, S3, API Gateway (WebSocket)
**Agent Framework:** [Strands Agents SDK](https://strandsagents.com/)

## Architecture

The streaming agent loop runs on a **Bedrock AgentCore Runtime** (sessions up to 8h, warm,
managed) — not the shared AWS CDK Blocks request handler — and streams chunks to the browser over the
**Realtime** BB. The Agent BB composes these internal BBs plus the runtime:

| Internal BB / resource | Purpose | Created when |
|-------------|---------|-------------|
| **FileBucket** | Session persistence (Strands SessionManager) | Always |
| **KVStore** | Frontend message history | `inferenceOnly: false` |
| **Realtime** | Streaming chunks to caller | Always |
| **AgentCore Runtime** | Hosts the streaming loop (co-bundled backend + `serve()`) | Always (AWS) |

```
stream()/resume() → InvokeAgentRuntime (returns once the runtime acknowledges the turn)
                ↓
     AgentCore Runtime container (agentcore-entry.ts): starts the turn as a BACKGROUND
     async task and returns an ack immediately
                ↓
         runAgent() → Strands agent loop → publishes chunks to Realtime (as the shared execution role)
                                         → persists messages to KVStore
                                         → SessionManager saves state to FileBucket
```

The RPC handler (`stream`/`resume`) only kicks off the turn; it does not hold the connection —
running the loop as a background task lets `InvokeAgentRuntime` return in seconds. The microVM then
stays alive on AgentCore's own terms: AgentCore polls the container's health endpoint, and the SDK
reports `HealthyBusy` while a background task is in flight, so AgentCore keeps the runtime running
(up to the 8h max session) and returns it to `Healthy` — eligible for reclaim — once the task
completes. The browser subscribes to the Realtime channel by `channelId` and receives chunks as the
loop runs, so a turn is bounded by the AgentCore session (8h), not by the request handler's
per-invocation limit or API Gateway's ~29s cap.

**Waiting for the acknowledgement (AWS only).** The runtime can start a turn before its acknowledgement
arrives, and it does not deduplicate turns by `dispatchId`, so sending a turn again can run it twice.
`dispatchTurn` (`agent.aws.ts`) therefore does two things:

- **It resends only after a throttle.** AWS documents a `ThrottlingException` (HTTP 429) as a denied
  request, so that turn did not start. The `retryOnlyThrottles` middleware sits inside the SDK's retry
  loop (`finalizeRequest` step, low priority) and sees the failure of each attempt. It passes a throttle
  on, which the SDK retries as usual, and wraps any other failure in an error the SDK does not retry.
  `dispatchTurn` unwraps it.
- **It waits at most 150 seconds for the answer.** AgentCore gives a new session 120 seconds to initialize
  and then answers with an error of its own. The limit is above that, so that error can arrive first; the
  extra 30 seconds are a margin, not a measurement. The time the SDK needs to get credentials is not
  covered.

When the time is over, the request gets no answer, or the answer is a 408 or 5xx, the turn may or may not
be running. The call then throws `StreamFailed` with a message that says the outcome is unknown. Any other
answer is thrown as the AWS SDK error.

**Compute model.** All AgentCore provisioning is kept self-contained in `AgentCoreRuntime`
(`agentcore-runtime.cdk.ts`) — the co-bundle, the `Runtime`, the shared role's AgentCore trust +
grants, the container env, and the handler's invoke permission — so it can later fold into a per-BB
compute abstraction (should one land) without touching call sites.

## Client streaming API (compute-agnostic)

The **client-facing** streaming surface is deliberately independent of *where*
the agent loop runs. The runtime shows up at exactly one seam — the **transport**
— so the same client code works over AgentCore + Realtime today and other runtimes
later. (The backend methods below are *not* part of this abstraction — they are
the current Realtime runtime's implementation, which a different runtime would
replace, not reuse.)

```
  CLIENT (browser) — compute-agnostic          BACKEND (Agent BB) — current runtime
  createChat({ transport, api })               stream() → dispatch turn → { channelId, dispatchId }
    └─ sendMessage(msg)                         getChannel() → Realtime channel handle
         fuses subscribe + run                  resume() → dispatch resume turn
         (no subscribe-before-send race)        runAgent() (private) → publishes chunks
  transport = the ONE runtime-specific piece
```

- `ChatTransport` (`transport.ts`) has two primitives: `run(turn)` (produce) and
  `subscribe(channelId)` (consume, an `AsyncIterable` with an `established`
  promise). `createChat`'s easy default fuses them; the flexible cases (fan-out,
  observer-only, decoupled produce/consume) drop to the primitives. This
  interface is the seam a future runtime implements — the app above it is
  unchanged.
- `realtimeTransport(io)` is the AgentCore + Realtime implementation of that seam. It
  bridges the callback-based Realtime channel (`subscribe(handler)` +
  `established`) into the `AsyncIterable` `ChunkStream` via a small
  single-consumer push queue (`ChunkQueue`), and maps `run` onto the app's
  `stream`/`resume` RPCs (which dispatch the turn to the AgentCore Runtime). A new runtime supplies a
  different transport here; nothing else on the client changes.

### Chat sessions: who owns the client state

`createChat` and the deprecated `useChat` run on one engine, `ChatSession` (`chat-session.ts`).
Every step of a chat is asynchronous, and the user can open another conversation during any of
them, so the question is what a step may touch when it finishes late. The answer is ownership:

- **A session per open conversation.** It owns the messages, the conversation and channel ids, the
  current turn and the subscriptions. The controller (`OpenSession`) holds only the current session.
  `newConversation()`, `loadConversation()` and `destroy()` close it, and the first two open another.
  A continuation holds the session it was started for, so a late result is written to a session
  nobody shows. The app's callbacks leave through one gate, `ChatSession.emit`, which does nothing
  once the session is closed.
- **A turn per send.** `Turn` owns the assistant message, `loading`, the failsafe timer and the
  once-per-turn error latch. A resume sent from `onInterrupt` starts while the paused turn is still
  finishing: what the paused turn does then changes only itself.
- **A lifetime for each of them** (`lifetime.ts`). `close()` is synchronous. It unsubscribes,
  including a subscription that is not confirmed yet, clears timers and settles the operations in
  progress. A resource that arrives after `close()` is released on arrival.

**Why the operations are generators.** An operation (`start`, `loadSteps`, `resyncSteps`...) makes each
external call as a step: `yield* step(() => api.getConversation(id))`. Its lifetime starts the call and
later resumes the operation, and does neither when it is closed. That check and the code after it run
in one synchronous job. With `await` they cannot: the promise settles at least one microtask before
the code after the `await` runs, `newConversation()` can run in between, and every `await` needs a
liveness check of its own that a later change can forget. A step whose promise never settles, such as
`established` of a subscription that was closed before the server confirmed it, does not hold anything
back: `close()` settles the operation. An abandoned operation is not unwound (no `finally` runs), so
everything it must release is registered with its lifetime.

**What an app sees while a conversation loads.** `getMessages()` keeps returning the messages shown
before, and `onMessagesChange` is not called, so the UI does not flash empty. `loading` belongs to the
turn, so leaving a conversation with a turn in flight clears it at once.

**Loading the conversation that is already open** reuses its session, so a turn in flight in it keeps
its `loading`. When the history arrives, the turn's own messages are kept after it, without the rows
that are already saved; also when the turn ended while the history was read, which can be behind. If
the history already holds the turn's outcome, only the history is shown and the turn ends; if it holds
the turn's interrupt, the turn pauses. That matters for `useChat`, which subscribes again on a reload:
the turn's final chunk is lost when it is published in between. The failsafe is armed before it
subscribes, for a read that is behind and for a subscription that fails. A message sent before the
first load finishes is kept in the same way.

The server methods (`stream()`/`getChannel()`/`resume()` and the private
`runAgent()`) are the Realtime path itself and remain the app's backend contract.
Only the `useChat` client hook is deprecated; use `createChat` instead.

## Conversation ownership

The conversation record in the `convos` table is keyed by `{ userId, conversationId }` and written by `createConversationId(userId)`, so its presence is the ownership proof. The messages table (partitioned by `conversationId`) and the session snapshot (keyed by session id) are not user-scoped on their own, so every method that touches them checks ownership first (`ownsConversation` in `agent.ts`): `stream()`/`resume()` throw `ConversationNotFound`, `getConversation()`/`getPendingInterrupts()` return `[]`, and `deleteConversation()` is a no-op for a conversation the caller does not own. "Not found" covers a missing and a foreign conversation alike, so the answer does not confirm that someone else's conversation exists.

**The caller's identity travels in an options object** (`getConversation(id, { userId, limit? })`, `getPendingInterrupts(conversationId, { userId })`, `getChannel(channelId, { userId })`), as `stream()`/`resume()` already take it, so later fields stay additive. There is no form without a `userId`: such a call would either return another user's data or silently change what it returns. With persistence enabled, anything that is not an object with a non-empty string `userId` throws `InvalidUsage`.

**The ownership read is strongly consistent** (`KVStore.get(key, { consistentRead: true })`). The documented flow is `createConversationId()` followed straight away by `stream()`, and an eventually consistent `GetItem` can miss the record that was just written and reject the user's first message on AWS. The mock is always strongly consistent, so the unit test simulates the lag.

**Realtime channels are user-scoped when persistence is enabled.** The default `channelId` is the conversation id, and a caller may choose any `channelId`, so an unscoped channel would let someone who knows a conversation id publish onto the owner's live channel (`stream({ conversationId: <own>, channelId: <theirs> })`) or subscribe to it with `getChannel()`. `invokeTurn` publishes a turn's chunks on `u/<encodeURIComponent(userId)>/<channelId>` under the `chunks` namespace, and `getChannel(channelId, { userId })`, `stream()`'s returned `channel` and `complete()` resolve the same key. The caller still sees and passes around the plain `channelId`. `encodeURIComponent` keeps the user segment free of `/`, so a Realtime channel token (which also authorizes sub-paths of its channel) for one user can never cover another user's channels. The AgentCore payload carries the plain `channelId` plus the `userId`, and the runtime computes the same key. `inferenceOnly` agents keep no owner record; with `sessionScope: 'user'` (the default, below) they use the same scoped key, and only with `sessionScope: 'shared'` do they publish on the bare `channelId`. Every chunks handle the agent hands out (`getChannel()`, `stream()`'s `channel`) is minted with Realtime's `scope: 'exact'`, so its token authorizes that one channel and none of the `/`-separated sub-channels under it: a `channelId` of `c/x` belongs to a different turn (and, with `'shared'`, possibly a different caller) than `c`.

**A turn without a conversation never runs in a conversation's session.** On AWS the `InvokeAgentRuntime` `runtimeSessionId` is derived from the `conversationId` for a conversation (the id itself, or its hash when shorter than 33 characters, so its turns and resumes reuse one warm microVM), and a turn without one, which has no state to keep, gets a fresh `turn-<uuid>` session (`runtimeSessionIdFor` in `agent.aws.ts`). The AgentCore entry (`handleInvocation` in `agentcore-invocation.ts`) takes `conversationId` from the request only, never from the session id: the ownership check in `stream()`/`resume()` covers only turns that carry a `conversationId`, so a session-id fallback would let a turn without one run in a conversation's session unchecked. As in the mock, such a turn has no persisted session.

**`inferenceOnly` agents have no owner record.** There is nothing to check a `conversationId` against, so by default (`sessionScope: 'user'`) the owner goes into the session key instead (below). `sessionScope: 'shared'` is an explicit opt-out: a `conversationId` is then a shared session key with no ownership check, safe only when callers can't choose it (or the `channelId`); the README says so. `resume()` throws `InvalidUsage` in that mode before anything else runs: the session has no owner, so any caller who knows the id could approve, or `trust`, its pending tool calls. The constructor refuses the mode up front (`InvalidModelConfig`) when a tool sets `needsApproval` or `interrupt`, since those prompts could never be answered; a handler that calls `interrupt()` itself can't be detected there, so the `resume()` refusal stays.

**`sessionScope: 'user'` (the default) keys an `inferenceOnly` session by its owner.** There is no conversation record to check ownership against, so the owner goes into the key instead: the Strands session id is `u-` + the SHA-256 hex of `JSON.stringify([userId, conversationId])` (`sessionIdFor` in `agent.ts`). A caller who passes another user's `conversationId` selects a different, empty session. The hash keeps the key a fixed-length, path-safe S3 prefix whatever the ids contain, and the JSON array keeps `('a:b', 'c')` and `('a', 'b:c')` apart. Realtime channels take the same `u/<userId>/<channelId>` form as with persistence, and on AWS the AgentCore `runtimeSessionId` is derived from the scoped key, so two users on one `conversationId` don't share a runtime session either. `stream()`/`resume()`/`getChannel()` require a `userId` (the `'anonymous'` default would put every caller in one scope), and so does `invokeTurn` on the runtime: the AgentCore entry passes a missing `userId` through, and the turn is refused and logged rather than run as `'anonymous'`. A missing `userId` throws `InvalidUsage` with a message that names the `'shared'` opt-out, since that is what an existing `inferenceOnly` agent hits first after upgrading. Switching scopes changes which stored session an existing `conversationId` resolves to, so sessions stored under the other key are not resumed.

**A `'shared'` session id is checked before dispatch (`validation.ts`).** With `sessionScope: 'shared'` the caller's `conversationId` is the Strands session id, a path in the session bucket, and on AWS the AgentCore `runtimeSessionId`, each with its own rules: Strands accepts only `[a-z0-9_-]`, and AgentCore 33 to 256 characters. `stream()` therefore calls `validateSharedSessionId()` in `AgentBase`, so the local and the deployed Agent refuse the same ids with the same `InvalidUsage` before anything is dispatched; `src/parity.test.ts` runs one table against both. Before, an id over 256 characters failed in a different way in each: locally the turn failed with `StreamFailed: Internal error`, and on AWS `stream()` rejected with AgentCore's raw `ValidationException`. Every other session id is a `createConversationId()` UUID or a fixed-length hash. `toRuntimeSessionId()` (`agent.aws.ts`) still hashes any id outside 33 to 256 characters, so no path can send AgentCore an id it rejects. The local FileBucket mock stores each `/`-separated key segment as one file name, which most file systems cap at 255 bytes, so a 256-character shared id is accepted by `stream()` locally and its turn then fails to save the session; S3 has no such limit.

## Session Persistence

Two storage backends, same FileBucket BB:
- **AWS:** Strands' native `S3Storage` → FileBucket-provisioned S3 bucket
- **Local:** Custom `FileBucketSnapshotStorage` → FileBucket mock (mirrors S3Storage key layout exactly)

**The configured system prompt wins over the restored one.** Strands' `session` snapshot preset includes `systemPrompt`, and the `SessionManager` restores it in its `InitializedEvent` hook, so on its own a conversation would keep the prompt of its first turn for good while its tools update. `createStrandsAgent` registers a `BeforeInvocationEvent` hook, which runs after that restore and before the first model call of every new turn, and sets `agent.systemPrompt` to the configured prompt (plus the untrusted-output instructions, below). The next snapshot then stores the current prompt. On the turn the prompt changes, the hook also drops every reasoning block from the restored messages: on models that keep earlier thinking, a reasoning block is tied to the system prompt it was produced under, and sending it back under a different prompt can fail the request. Leaving out all earlier reasoning is valid; on every other turn the prompt is unchanged and the reasoning is sent back as before.

**A resumed turn finishes on the prompt it started with.** A turn that pauses on an approval holds an open tool call, and models that think expect that call back with the reasoning that led to it. Dropping the reasoning breaks that rule, and keeping it under a changed prompt can fail the request. So the hook isn't registered for a `resume()`: the restored prompt and reasoning stay as they were, and the changed prompt applies from the conversation's next turn, which then drops the earlier reasoning. The tools are still the deployed ones. If the deploy also marked a tool `untrustedOutput`, its output is wrapped at once, but the system prompt explains the wrapper only from the next turn.

**Missing-snapshot parity.** A genuinely missing first-turn snapshot already comes back as `NoSuchKey`/`NoSuchBucket` → `null` (and a missing manifest as an empty one) from `S3Storage` itself, which Strands' `SessionManager` treats as "start fresh" — the same contract the local `FileBucketSnapshotStorage` honours (it returns `null` when `bucket.get` is falsy). So the deployed read paths are delegated to `S3Storage` **unchanged**: no wrapper is needed to start a true first turn fresh. A read that fails for any **other** reason — `AccessDenied`, a 5xx, a corrupt object — means the snapshot may exist and simply was not read, so it **rethrows and surfaces**. It must NOT degrade to a fresh start: `SessionManager` overwrites `snapshot_latest.json` after a fresh start, so swallowing a transient fault on turn N would silently overwrite an established conversation's saved history with a blank one (a single 503 on turn N erases turns 1..N-1). A read fault cannot be distinguished from a genuine first turn, which is exactly why it must not be treated as one. The diagnostic value is kept where it belongs: a rethrown restore error propagates into `runAgent`'s catch, which logs the deepest cause's `name`, `httpStatusCode` and `requestId` (flattened out of the non-enumerable `.cause` by `errorCauseShape`) at **`error`** level — above the deployed agent's default `error` log level, so the concrete production error shape is captured without a data-loss fallback. See the `createDeployedSnapshotStorage` JSDoc in `src/agent.aws.ts`, the `errorCauseShape` guard, and the rethrow regression tests plus the parity tripwire (`SessionManager does not read the manifest on a fresh-session restore`) in `index.test.ts`.

## Sliding window trimming

`createConversationManager` in `agent.ts` wraps Strands' `SlidingWindowConversationManager` instead of passing it to the agent. Strands trims after every turn once the window is full. That moves the start of the history on each turn, so the message part of the prompt cache never matches. The wrapper trims to `windowSize` only when a turn leaves more than `windowSize + ceil(windowSize / 2)` messages, so the turns in between share a prefix.

- **The inner manager is not registered with the agent**, because its own hook would still trim every turn. The wrapper delegates `reduce()` to it, so the choice of cut point (a user message, tool calls kept with their results) and the recovery from a context overflow stay Strands' own.
- **The trim hook runs at `HookOrder.SDK_FIRST`**, before `SessionManager` saves the snapshot. Strands before 1.29 saved first, so its trim was lost and the history grew without limit; with this order the result is the same on both sides of 1.29.
- **A paused turn is not trimmed.** While a turn waits for an approval, the history ends with a user message and the pending tool call is kept in the interrupt state. The trim waits until the turn ends, so the resumed call still starts from that user message whatever the window size.
- **Only the session snapshot shrinks.** The messages table keeps every row. An `inferenceOnly` agent has no messages table, so what a trim removes from its snapshot is lost.
- **The cost depends on the cache.** While the cache is warm, sending up to half a window more is cheaper than writing the history to the cache again on each turn. With a cold cache, or caching off, it is dearer.

## Untrusted tool output

`ToolDefinition.untrustedOutput` wraps a tool's result in `<untrusted-data id="<nonce>" source="<tool>">…</untrusted-data id="<nonce>">` (see `src/untrusted.ts`). The nonce is random per conversation, and the system prompt names it and tells the model the block is data. It is kept in the Strands agent's `appState` (which the session snapshot persists), created on a conversation's first turn and reused after, so the prompt and the wrapper always agree and the prompt stays byte-identical across turns for the prompt cache. A turn without a session (`inferenceOnly`, or no `conversationId`) gets a fresh nonce.

- **Both paths are wrapped.** Strands turns a thrown tool error into an error tool result whose text is `Error: <message>`, which reaches the model like a result does. So the tool callback catches the handler's error and rethrows a new `Error` whose message is the wrapped text (the original stays on a non-enumerable `cause`, and its shape — name plus any AWS status and request id, never the message, which can echo untrusted content — is logged at `warn` via `errorCauseShape`). Strands' `InterruptError` is rethrown untouched, because an `interrupt()` call is control flow, not a failure.
- **Detect on the normalized form, rewrite only on a hit.** The nonce and delimiter-shaped text are looked for in an NFKC-normalized copy (fullwidth and other compatibility forms fold to ASCII) stripped of invisible characters: zero-width spaces and joiners, the combining grapheme joiner, the word joiner and invisible operators, the BOM, the soft hyphen, bidirectional controls (including U+061C), Mongolian free variation selectors, Hangul fillers, variation selectors (U+FE00–U+FE0F, U+E0100–U+E01EF), and the Unicode tag block (U+E0000–U+E007F). `untrusted` and `data` joined by whitespace, any dash or a connector are all neutralized to `untrusted_data`. Without this, `＜/ｕｎｔｒｕｓｔｅｄ-data id="…"＞` or `untrusted​-data` slip past an exact match while a model still reads them as the closing tag. Only a string with a hit is replaced by its normalized, neutralized form, so that string can change (`x²` → `x2`, ZWNJ dropped from Persian, emoji ZWJ sequences split). Every other string reaches the model unchanged, apart from tag characters, which are always removed because some models read them as hidden ASCII. A structured result is sanitized string by string (keys and values) before `JSON.stringify`: normalizing the serialized text instead would fold a fullwidth `＂`/`＼` (which `JSON.stringify` doesn't escape) into a raw `"`/`\` and break the JSON. A last nonce/delimiter pass on the serialized text catches anything formed across tokens; it adds no `"` or `\`, so the JSON stays valid. None of this touches trusted tool results.

## `complete()` and recorded turn outcomes

`complete()` subscribes to the turn's Realtime channel only when it is called, which is after `stream()` has dispatched the turn. Realtime pub/sub is not durable, so a terminal chunk (`done`, `error`, `interrupt`) published before that subscription reached the server was dropped and `complete()` waited forever. On AWS the turn runs on the AgentCore Runtime, so a fast turn (a warm session, a resume, the canned provider) can finish before the Lambda's server-side subscription is in place. Locally, any `await` between `stream()` and `complete()` was enough.

**Fix: each turn records its outcome before publishing it, and `complete()` reads that record.** `stream()` and `resume()` give each dispatch a `dispatchId` (a UUID, carried in `AgentTurnPayload` and the `InvokeAgentRuntime` body). Each of the turn's terminal publishes goes through `publishTerminal`, which records the chunk under that id first. The record is the source of truth for `complete()`: it reads it at once, which settles a turn that already ended, and then again after 250 ms, doubling up to every 5 s, until it finds it (it stops reading after 8 hours, the longest a turn can run). It also subscribes to the channel, so a live final chunk settles the wait without waiting for the next read. The subscription only makes the common case faster, and covers a turn that recorded nothing (see mixed-version deploys below). The wait therefore doesn't depend on the subscription seeing the chunk.

**One store in every layer: the session bucket (`turn-outcomes.ts`).** The turn writes `bb-agent.turn-outcomes/<dispatchId>.json` to the agent's session bucket and `complete()` reads it back. Locally that is the mock FileBucket; on AWS the turn writes from the AgentCore Runtime and `complete()` reads in the Lambda (both run as the shared execution role, which already has the bucket grant). S3 reads are strongly consistent after a write. The dot in the prefix keeps it apart from the session snapshots, which share the bucket under `<sessionId>/`: Strands accepts only `[a-z0-9_-]` in a session id, and an `inferenceOnly` agent with `sessionScope: 'shared'` uses the caller's `conversationId` as the session id, so without the dot a conversation named like the prefix would expire with the outcomes. Nothing deletes these objects, because most turns are read by a browser and never by `complete()`:

- **AWS:** the CDK layer adds a lifecycle rule that expires the prefix after 1 day. The bucket is versioned, so an expired object stays as a noncurrent version for the bucket's noncurrent-version retention (90 days by default). Records are keyed by `dispatchId`, not by conversation, so `deleteConversation()` doesn't remove them; expiry does.
- **Local/mock:** the mock FileBucket applies no lifecycle rules, so the records stay in `.cdk-blocks/local/data` until it is deleted, as the session snapshots do.

That matters on AWS, where a server-side subscription can miss the final chunk in three ways that `complete()` can't detect. The deployed `$default` handler confirms a subscription right after writing it, before the `channel-index` GSI that `publish()` queries shows it. API Gateway closes a socket that is idle for 10 minutes (a long silent tool call) and any socket after 2 hours, and the server-side subscription doesn't reconnect. The subscription can also be refused (no token secret, no `wsUrl`). In each case the next read of the record settles the wait.

**Each final chunk carries its dispatch id**, like every other chunk of the turn (see [Turn identity](#turn-identity)), in the record as well as on the channel; the field is optional in the chunk schema and type. `complete()` ignores a live final chunk stamped with another dispatch's id. This matters because the record is readable before the publish finishes. A caller can read a paused turn's interrupt, call `resume()`, and subscribe for the resumed dispatch while that interrupt is still being published. Without the stamp, the late interrupt would settle, and be memoized as, the resumed wait. The non-final chunks carry the id too, and `complete()` ignores them as before.

Mixed-version deploys: an AgentCore Runtime still on the previous version ignores the new `dispatchId` request field. It records nothing and publishes unstamped chunks. `complete()` accepts an unstamped final chunk, because it can't attribute it. During such a deploy it therefore behaves as it did before this change (live chunk only, and a late interrupt from an earlier dispatch can still be taken for the resumed one).

**No channel credentials to keep fresh.** Each wait subscribes with `rt.subscribe()`, which signs its own credentials when it is called. The public `result.channel` handle is unchanged and isn't used by `complete()`.

**Costs.** A caller that never calls `complete()`, such as the `createChat` path, still pays for every turn:
- locally, one small file in `.cdk-blocks/local/data`;
- on AWS, one S3 PUT before the terminal chunk. That adds an estimated (not measured) tens of milliseconds to `done` and nothing to time to first token. At standard S3 pricing PUTs cost about $5 per million, plus storage for the expiring objects.

A call to `complete()` adds one server-side subscription and the reads of the record: one for a turn that already ended, otherwise 10 in the 29 seconds an API method can wait, and 12 a minute after that. S3 GETs cost about $0.40 per million. A wait the caller stopped awaiting keeps reading until the turn records its outcome, or for 8 hours if it never does. Its timer keeps the process alive meanwhile: an unreferenced timer would let a script that awaits `complete()` exit before the next read whenever its subscription delivers nothing, since a pending promise alone doesn't hold the event loop open. The write is bounded at 3 s and best-effort: a failed or slow write is logged, the chunk is published anyway, and `complete()` falls back to the live chunk alone, which is the old behaviour.

**Retention bounds the guarantee.** `complete()` finds a finished turn only while its record exists: one day on AWS, and locally until `.cdk-blocks/local/data` is deleted. Called later than that on a turn that has already ended, it waits for a chunk that will not come, as before. A turn can also record more than one final chunk, for example when publishing `done` fails and the outer catch then records an `error`; the later record replaces the earlier one.

**Rejected alternative: subscribe before dispatching.** It would need no storage, but every `stream()`/`resume()` on AWS would open a server-side WebSocket and wait for `established` before the turn starts. The `$connect`/`$default` routes run on the same handler Lambda, so that means two more invocations, often in a cold second execution environment, plus waiting for the subscription to be confirmed, all added to time to first token and to the RPC's API Gateway budget. Every browser message would pay that to benefit `complete()` callers only. Two other alternatives were also rejected:
- Reading the outcome from the messages table: `inferenceOnly` agents and turns without a conversation have no history, and `KVStore` queries are eventually consistent.
- Asking the AgentCore session for the outcome: it would need a second request type on the invocation contract, and AgentCore may refuse an invocation while another one on the same session is still in flight.

**Semantics kept or chosen.** These hold in-process only, since `AgentStreamResult` doesn't serialize `complete()`:
- Once a wait has settled on `done` or `error`, calling `complete()` again returns that outcome, whatever happens on the channel later (every turn of a conversation shares one channel). Concurrent calls share one wait.
- A wait that settled on an interrupt isn't final: the next `complete()` waits for the turn that resumes it. This is the README's headless approval loop. What ties a `resume()` to the turn it continues is the interrupt it answers: `resume()` records the dispatch it starts under each interrupt id it answers (`resumedInterrupts`, keyed with the session id, at most 1,000 interrupts; a failed `resume()` dispatch isn't recorded), and a result follows the dispatch recorded for the interrupts its own turn reported. The channel and the order of `stream()` calls don't decide it: `channelId` is the caller's choice, so two conversations can share a channel, every turn of a conversation shares one, and a message sent into a paused conversation fails without becoming the turn that is resumed. The key holds the session id and not the `conversationId`, because an interrupt id is only unique within its session: on an `inferenceOnly` agent two users can use the same `conversationId` for their own sessions, and a `resume()` takes its interrupt ids from the caller, so a conversation-wide key would let one user's `resume()` redirect another user's `complete()` to the outcome that `resume()` recorded. `complete()` then knows the resumed dispatch's id and reads its record. This also holds when `complete()` is first called after the `resume()`: it reads the paused turn's interrupt, finds it already resumed, and goes on to the resumed dispatch. When another process dispatched the `resume()`, as an approval in another Lambda invocation does, the id isn't known here, so `complete()` takes the next final chunk on the channel from another dispatch. That path has no record to read, so it only sees a chunk published after it subscribed, as before this change.
- `complete()` has no internal timeout, because a turn can run for up to the 8h AgentCore session. Adding one would reject long turns that resolve today, so the JSDoc and README tell callers to bound it themselves.
- A failed subscription doesn't reject `complete()`: the record still delivers the outcome. Only a turn that records nothing and whose live chunk the subscription misses is never seen, as before.

## Runaway-protection caps

`AgentConfig.maxLlmCalls` / `maxToolIterations` (default 20, `false` disables) bound runaway cost. They're enforced in `runAgent` by counting Strands' `BeforeModelCallEvent` / `BeforeToolCallEvent` hooks and calling `agent.cancel()` once a cap is exceeded; cancellation ends the stream normally (`stopReason: 'cancelled'`), which `runAgent` surfaces as an `error` chunk and then skips the final persist + `done`.

**Scope is the whole logical turn, including across HITL resumes.** The counters are stored in the Strands agent's `appState` (keys `__bbAgentModelCallCount` / `__bbAgentToolCallCount`), which the `SessionManager` persists with the session snapshot — the same mechanism the `trusted:<tool>` flags use. A turn that pauses on an interrupt and continues via `resume()` therefore keeps counting on its existing budget. Locals in `runAgent` would reset on every resume, letting an auto-approving or trusted-tool resume loop re-enter itself indefinitely — exactly the runaway these caps exist to stop.

**The reset is lazy, and it has to be.** The `SessionManager` restores the snapshot's `appState` *during* `stream()`, i.e. after `runAgent` has already set up its hooks — so zeroing the counters up front is silently overwritten by the previous turn's values and the budget leaks from turn to turn (a second message on the same conversation would start at the first turn's count and trip immediately). Instead, a fresh turn mints a `turnId` and the first cap hook to fire notices the stored `__bbAgentCapTurnId` is stale, zeroes the counters, and claims the turn; a resume mints no id, so it continues on the restored counts. Strands has no per-turn identifier to reuse here — `invocationState` is a caller-supplied bag, and a per-invocation id would change on every `resume()`, which is the opposite of what's needed.

A tool call cancelled by the tool cap still gets an `AfterToolCallEvent` (Strands reports the cancellation as the call's result), so the `tool-call` row already written to the message table keeps its `tool-result` partner — no dangling `tool_use` is left for the next turn to replay. `runAgent` additionally writes an `assistant` row carrying the stop reason in `metadata.error`, so a reloaded conversation explains why it ended.

**A turn that does not finish keeps its token usage.** The row of a turn stopped by a cap carries `metadata.usage`, like the row of a finished turn. For a turn that throws, `invokeTurn` reads the Strands agent's `metrics.accumulatedUsage` when it writes the error row, so the calls made before the failure are counted. Strands adds a call's usage once the call completes, so the call that failed is not included. If the turn fails after its row was saved, the error row carries no `usage`, so no call is recorded twice. If the save of that row rejects, the write may still have reached the table (e.g. a timeout), so the error row reuses its `messageId` and overwrites it. It keeps the text of the turn, unless the row was too large to save, and its `metadata.error` replaces the stop reason of a cap. As on the row of a finished turn, the usage of a turn that continued via `resume()` covers the calls after the resume only: each segment runs a new Strands agent, and the session does not store its metrics.

**Cancelled tool calls publish no tool chunks.** Strands runs every `BeforeToolCallEvent` hook before it yields the event to the `stream()` loop (`_streamCore` awaits `_invokeCallbacks(event)` and only then yields it), so by the time `runAgent` sees the event, `event.cancel` holds the decision of the HITL hook (the user denied the approval) and of the tool cap. A cancelled call never runs, so `runAgent` publishes no `tool-call` chunk for it, and remembers its `toolUseId` to skip the `tool-result` chunk for the cancellation result that Strands emits next. A call that pauses for approval isn't yielded at all on the paused segment: the HITL hook's `interrupt()` throws, and Strands throws that back into the loop instead of yielding the event. It is yielded once, when the turn resumes with the answer, so an approved call publishes exactly one `tool-call` and one `tool-result`. The message table is unchanged: a cancelled call still writes its paired `tool-call`/`tool-result` rows, and the `tool-result` row records the denial for audit.

## Infrastructure (CDK)

The CDK class provisions:
- **FileBucket:** `${id}-sn` — session snapshot storage, plus the turn outcomes `complete()` reads (`bb-agent.turn-outcomes/`, expired after 1 day)
- **KVStore:** `${id}-convos` / `${id}-messages` — conversation metadata + history (only when `inferenceOnly: false`)
- **Realtime:** `${id}-rt` — streaming namespace `chunks`
- **AgentCore Runtime** (`${id}-runtime`, via `AgentCoreRuntime`) — the co-bundled backend + `serve()`
  harness. It runs **as the shared CDK Blocks execution role** (`Scope.executionRole` / `BlocksRole`) —
  the same role the Lambda handler runs as — so it **inherits every Building Block's grants**, including
  **Realtime publish** (`execute-api:ManageConnections` + the connections table, granted to the handler
  by the `${id}-rt` Realtime child), other BBs an agent's *tools* touch (KVStore, tables, etc.), and
  this agent's own session bucket (S3) and conversation/message tables (DynamoDB). `AgentCoreRuntime`
  adds to that shared role only what's AgentCore-specific and not already carried:
  - **Trust:** the `bedrock-agentcore.amazonaws.com` assume-role statement, so the runtime can assume
    the shared role. Scoped by `aws:SourceAccount` + `aws:SourceArn` (AWS's recommended AgentCore trust
    policy). Added here — not in core — so a Realtime-only app never trusts AgentCore.
  - **Bedrock:** `InvokeModel` + `InvokeModelWithResponseStream` on all foundation models and inference profiles
- **Handler grant:** the shared role is granted `bedrock-agentcore:InvokeAgentRuntime` (wildcard runtime
  ARN, to avoid a role↔runtime dependency cycle) so the RPC handler can start the loop.

The README's [Permissions](./README.md#permissions) section lists these statements and the grants the loop inherits, for app authors.

The container gets four environment variables: `BB_AGENT_ID`, `BLOCKS_STACK_NAME`, and the config
location `BLOCKS_CONFIG_BUCKET` / `BLOCKS_CONFIG_KEY`. `BB_AGENT_ID` + `BLOCKS_STACK_NAME` let the
co-bundled backend re-derive its resource names in-process (session bucket, conversation/message
tables) via the SDK-identifier registry — the same derivation the handler uses — so those names aren't
injected. `BLOCKS_CONFIG_BUCKET`/`BLOCKS_CONFIG_KEY` point the container at the shared config blob
(from core's `getConfigLocation()`); `loadConfigToProcessEnv()` loads the **same full app config the
handler does**, which is how the loop gets `BLOCKS_RT_CALLBACK_URL` (registered by the Realtime BB) and
every other `registerConfig()` value a tool's Building Block may read. IAM to read the blob is inherited
from the shared execution role.

The config blob is uploaded by a deployment that is not ordered before the Runtime, so the container can
start before the blob is readable. The entry (`serveBackend()`) starts the harness at once and imports the
backend only after a config load finds the blob; until then each invocation loads the config again and
fails, so the caller's `stream()` rejects instead of running a turn that cannot publish to Realtime. This
is the same rule the Lambda handler follows for its cold start.

> **Note:** The runtime (`agent.ts`) and CDK (`index.cdk.ts`) layers both create the internal BBs on the Agent scope (`this`) with the **same child ids** (`sn`, `convos`, `messages`, `rt`). Same id → same `fullId` → same derived physical name, so the deployed loop resolves the exact resources CDK provisioned. A derived name is not always the `fullId` itself (FileBucket shortens a `fullId` over S3's 63 characters), so the runtime always addresses a child by the identifier it registered (`getSdkIdentifiers(child)`), never by its raw `fullId`. The two `KVStore` children also take their options from one place in both layers: `conversationsTableOptions` and `messagesTableOptions` in `schemas.ts`.

## Model Providers

All providers are Strands model implementations, mapped from CDK Blocks' `ModelConfig` via `model-factory.ts`:

| Provider | Strands Class | Use Case |
|----------|--------------|----------|
| `canned` | `CannedProvider` (custom) | Local dev — keyword-based responses with tool call support |
| `bedrock` | `BedrockModel` | AWS — Amazon Bedrock models |
| `openai-api` | `OpenAIModel` | Any OpenAI-compatible endpoint (OpenAI, Ollama, vLLM, Bedrock Mantle). A Mantle endpoint without `apiKey` authenticates with short-term Bedrock API keys minted from the agent's AWS credentials |

### Strands and its peer dependencies

Strands is loaded with `import()` on the first agent turn, but a bundler still resolves it in every app, because the `aws-cdk-blocks` umbrella re-exports `Agent`. Its required peer dependencies (`@modelcontextprotocol/client`, `@opentelemetry/api` and `zod`) are therefore `dependencies` of this package: the app declares only the umbrella, and pnpm with `autoInstallPeers: false` or npm with `legacy-peer-deps` would otherwise not install them.

## CannedProvider

Custom Strands model provider for local development. No network, no API keys, no costs.

- Returns instant keyword-based responses (e.g., prompt contains "weather" → weather response, otherwise a default canned response)
- Streams word by word, matching the same `ModelStreamEvent` protocol as Bedrock/OpenAI
- Triggers tool calls when the prompt mentions a tool name (or a `cannedTriggers` keyword) — splits camelCase names into words (e.g., "weather" matches `getWeather`) and emits Strands `toolUse` events. Matching is on word boundaries, not substrings, so "category" does not fire `getCat`.
- Derives tool input from, in order of preference: the tool's `cannedExamples`, the schema `default` (from Zod `.default()`), the first `enum` value (for enum fields), then a generic placeholder by type (`'sample'` / `1` / `true` / `[]`)
- After Strands executes the tool and sends the result back, returns an acknowledgment that carries the tool's output (`I called the tool. Output: <result> [canned tool response]`)
- Token usage reports zeros (no real model call)

`ModelConfig.cannedResponses` is forwarded to the lazily imported provider as `responses`. Inline dictionaries and JSON-file dictionaries replace only the built-in text lookup; tool-result summaries and tool selection still take priority, and the generic unmatched fallback remains. Inline phrase patterns use the existing phrase cache; file-backed phrases do not add cache entries. Selected custom text is streamed verbatim; default text keeps the existing word-by-word emission.

Inline dictionaries are validated once when the provider is created; each provider owns its snapshot. Matching patterns are compiled and cached on first use. Invalid inline configuration fails before tool selection. `Agent` creates a fresh provider for each turn.

File paths are resolved against `process.cwd()` when the provider is created. Each text selection reads and validates one complete dictionary snapshot, so subsequent requests see file updates without a watcher. Tool paths skip file access. Failed reads or validation do not retain stale responses, and the next request retries. Writers should replace the JSON file atomically using a temporary file in the same directory and rename.

## Reconnect Recovery (createChat & useChat)

Both client surfaces, `createChat`/`realtimeTransport` (the **preferred** path) and the deprecated
`useChat` hook, recover through the same code (`ChatSession.resync`).
`createChat` subscribes to the agent's Realtime chunks channel once per turn and `useChat` once per
conversation, and both rely on the transport's transparent reconnect (bb-realtime). `createChat` wires it through
`realtimeTransport`, whose `subscribe` forwards a `{ onMessage, onReconnect?, onDisconnect? }`
options object to the overloaded `channel.subscribe`; `useChat` wires it through the app's own
`subscribe` adapter. Because WebSocket pub/sub is not durable, the client treats the
**persisted conversation as the source of truth** and recovers around the gap:

- **Subscribe adapter must forward verbatim.** The client calls the consumer's `subscribe` with a
  `ChatSubscribeOptions` *object* (`onMessage`/`onReconnect`/`onDisconnect`), and that argument must
  reach `channel.subscribe(...)` unchanged. With `createChat`, `realtimeTransport` does this forwarding
  for you — it passes the options object straight to the overloaded `channel.subscribe`; with `useChat`
  the app's own `subscribe` adapter must forward it. Both middlewares branch on
  `typeof arg === 'function'` first, so a callable-with-props hybrid would silently drop the extra
  callbacks and disable reconnect recovery.
- **On reconnect (`resync`)** the client re-reads `getConversation` (recovers a final
  assistant message if the turn completed during the gap) and `getPendingInterrupts` (recovers a
  missed interrupt). A read that resolves after a live terminal chunk already resolved the turn is
  ignored (`Turn.inFlight`), and so is a pending interrupt that another turn raised: the read can
  still list the one the current turn answers. A re-sync failure is
  surfaced through `reportError` so the once-per-turn `onError` contract holds.
- **Whose row it is.** The backend writes a turn's user row inside the turn, after `stream()` returns,
  and the read is eventually consistent, so it can end at the last row of an earlier turn. The turn's
  own rows decide: see [Turn identity](#turn-identity). While the send is still pending, the client
  waits for the turn's id before it reads (with the failsafe armed).
- **A turn that failed during the gap** is recovered from the row the backend saves for it: an
  assistant row with a string `metadata.error` (`persistedTurnError`). Its `content` is empty when the
  turn threw, and holds the partial text when a runaway cap (`maxLlmCalls` / `maxToolIterations`)
  stopped it, or the turn's text when only the save of its last row failed. The client adopts any
  partial text, then ends the turn through `failTurn()`, the same path a live `error` chunk takes:
  `loading` clears, the failsafe is disarmed, and `onError` fires once with the recorded message (typed
  by `errorName`, e.g. `AgentErrors.ModelUnavailable`, as for a live chunk), instead of waiting out the
  failsafe below.
- **Bounded failsafe (`RECONNECT_FAILSAFE_MS = 660_000`, ~11 min).** A last-resort timer cleared/re-armed
  by every received chunk, so it fires only after *complete silence* — never during a long tool-call
  gap or a slow post-reconnect stream. It must exceed the API Gateway 10-min idle timeout + reconnect
  budget, otherwise a normal idle→disconnect→reconnect cycle would trip a spurious 'Timed out'. It is
  the backstop, not the primary recovery (which is the `done` chunk / DB re-sync). It is armed on
  reconnect AND on a terminal `onDisconnect('error')` while loading — the give-up / all-stale-token
  paths (past the transport's ~2h connect-token ceiling) surface `onDisconnect('error')` but NOT
  `onReconnect`, so wiring the failsafe to that reason too is what guarantees the spinner clears even
  when no channel comes back. The failsafe intentionally arms on **any non-`'client'`** `onDisconnect`
  reason, not just `'error'`: `'client'` is our own unsubscribe (`newConversation`/`destroy`) and is
  excluded, but a future terminal `'timeout'`/`'unknown'` drop that fires no `onReconnect` still can't
  hang the spinner. A spurious arm on a reason that is actually followed by `onReconnect` is harmless —
  it self-corrects, since the recovered turn re-arms on its next chunk and clears on the terminal chunk /
  re-sync.
- **Send-path failsafe.** A rejected `sendMessage`/`respondToInterrupt` RPC goes to `sendFailed`,
  which resets `loading`, drops the empty assistant placeholder, and reports the error once. A 504 may
  still have started the turn server-side. The send is treated as failed: `sendFailed` ends the
  turn, so a reconnect re-sync (which acts on a turn in flight only)
  will NOT auto-adopt that started turn's persisted text into the in-flight bubble. The started turn's
  result is still persisted and is recovered the next time the app opens the conversation
  (`loadConversation`) — not automatically on the reconnect that follows the failed send.
- **onInterrupt may re-fire on reconnect** for a still-pending interrupt (both `loadConversation` and
  `resync` surface pending interrupts). Handlers should key/dedupe by interrupt id.

## Turn identity

The turns of a conversation share a Realtime channel and a message history. A chunk can arrive after
its turn was over for the client: a late `text-delta` and `done` of the previous turn, delivered on the
subscription of the next one, showed the old text as the new answer and closed the stream before the
new turn's chunks came. A history read can be behind and end at an earlier turn. Both are attributed by
id, in `turn-identity.ts`.

**What a turn writes.** `stream()` and `resume()` mint a `dispatchId` on the server for every dispatch;
no caller can choose it. The turn puts it on every chunk (`publishChunk`) and every row it writes, with
`resumedInterruptIds`, the interrupts its `resume()` answered: empty for a turn of `stream()`. Both come
from the turn's payload, not from the restored session, so a turn that fails before it starts tags its
error too. The fields are optional: older rows and the chunks of an older agent runtime have neither,
and a runtime from before `resumedInterruptIds` puts a `dispatchId` on final chunks only. The empty list
tells a message's turn from a turn of such a runtime.

**What the client knows.**

- *A message.* `stream()` returns the `dispatchId`, and the app's method passes it on.
- *A resume.* `resume()` returns nothing. The client knows which interrupts it answered, and nobody
  else does, so the turn whose `resumedInterruptIds` are exactly those is its turn. The first chunk or
  row that matches binds its `dispatchId`.

An interrupt id alone does not identify a pause: Strands builds it from the model's tool-call id, which
some providers repeat (the canned provider did after a restart, and now uses UUIDs). So a turn the
client knew before it sent the resume is ruled out first, and rows count only when they come after the
`interrupt` row of the turn that paused. The set of known turns is a snapshot taken when the turn is
sent. An id first seen later may be this turn's.

An `approval` row is no evidence. `resume()` saves the approvals before it dispatches the turn, so a
dispatch that failed leaves one that belongs to no turn. That is also why it carries no `dispatchId`.

**The rules** (`attribute`), for a chunk and for a row:

| The turn's id | The chunk or row | Result |
|---|---|---|
| any | has no id: older agent runtime | taken for the turn's, as before ids existed |
| known | has the same id / another id | the turn's / dropped |
| not known | has the id of a turn known before the send | dropped |
| not known, a message: the app's method returned no id | has any other id | taken for the turn's, as before |
| not known, a resume | has another id, but not what it answers: older agent runtime | taken for the turn's, as before |
| not known, a resume | answers exactly the same interrupts / does not | the turn's / dropped |

**Before anything else.** A chunk is attributed before it reaches `onChunk`, restarts the failsafe or
changes `loading`, and before it can end the stream. `ChatTransport.subscribe` gets a `turn` option for
that (`TurnChunkFilter`): `realtimeTransport` holds the chunks that arrive while the send is pending, and
once it returned delivers the turn's in order and drops the rest. `createChat` starts to consume the
stream only then, so holding them delays nothing. A custom transport that ignores the option still
works, because the session applies the same filter to what it receives. If such a transport ends its
stream on another turn's `done`, the chunks after it are lost.

`useChat` has one subscription for all turns, so its session holds the chunks, and only those that the
pending id will decide about. Between turns it takes chunks of any turn that it has not seen end, so it
still follows a turn started in another tab.

**It always ends.** Held chunks are dropped when the send is rejected or the session closes. While
chunks are held, or once the final chunk of an unknown turn was dropped during a resume that is not
recognized yet, the failsafe is armed, so a turn that is never recognized can't leave `loading` set.

**Reconnect** (`readOutcome`). With its id known, a turn is completed or failed when it has an assistant
row, and running otherwise. When the turn has no rows in the read and the last row names another turn,
the read is behind. A resume that is not recognized in rows that carry ids keeps waiting.
`guessOutcome` is the fallback for a last row that can't be attributed: it has no id, or the turn has
none. It takes the row for the turn's when it extends the streamed text; when nothing was streamed,
unless the read holds fewer user rows than the client shows and the row equals the previous answer; and
never when it is an error row and the previous turn may have failed.

**Known limits.**

- *A resume that was rejected but ran, then sent again.* A 504 can mean that the turn started. Both
  turns then answer the same interrupts, and the client shows the one it sees first. Nothing hangs.
  Independently of what is shown, the approved tool can run twice: the session is saved when a turn
  ends, so a second `resume()` that starts before that restores the same pause and runs the tool again.
- *A provider that repeats tool-call ids, a late live chunk of an older resumed turn, and a client that
  never saw that turn.* The chunk then answers the same interrupts and is of no known turn.
- *An app whose method returns no `dispatchId`.* A late chunk of an earlier message that this client did
  not see end is taken for the current turn's. An outdated read is judged by the fallback, which is
  wrong when it is two or more turns behind, or ends at a turn that ended on the failsafe with less text
  than it saved.
- *An older agent runtime, or rows saved by one.* The same, for the chunks and rows without an id.
- *An `inferenceOnly` agent* keeps no rows, so a reconnect recovers nothing; the live rules apply.

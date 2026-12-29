---
"@aws-cdk-blocks/bb-agent": minor
"aws-cdk-blocks": minor
---

feat(bb-agent): the chat clients tell the current turn from earlier ones by its id

The turns of a conversation share a Realtime channel and a message history, and nothing on a chunk or a message said which turn wrote it. A late chunk of the previous turn could be shown as the new turn's answer, and its `done` ended the new turn's stream. After a reconnect, `createChat` and `useChat` compared texts to decide whether the turn had finished, and could adopt an earlier turn's answer or wait 11 minutes for a turn that had failed.

- `stream()` returns the turn's `dispatchId`, also in the serialized result: `{ channelId, channel: null, dispatchId }`.
- Every chunk, and every message a turn saves, carries `dispatchId` and `resumedInterruptIds`, the interrupts its `resume()` answered (empty for a turn of `stream()`). `getConversation()` returns both. They are absent on `approval` messages and on messages saved before this version.
- `createChat` and `useChat` drop chunks of another turn before they can change anything, and after a reconnect go by the turn's own messages.

To use it, return the `channelId` and `dispatchId` of `agent.stream()` from your backend method, and return that method's result from the `sendMessage` callback of `realtimeTransport` (or of `useChat`'s `api`):

```ts
sendMessage: (channelId, message, conversationId) =>
  api.agentStream(message, conversationId ?? undefined, channelId),
```

`sendMessage` and `resume` of `realtimeTransport` may now return anything (`Promise<unknown>`). An app that returns nothing keeps working as before. If your `getConversation` maps the messages, keep `dispatchId` and `resumedInterruptIds`.

A custom `ChatTransport` can return `dispatchId` from `run()` and apply the new optional `turn` option of `subscribe()` (`TurnChunkFilter`). One that does neither keeps working.

The canned model provider now gives every tool call a unique id, so an interrupt id does not repeat in a conversation after the dev server restarts.

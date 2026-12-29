---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

fix(bb-agent): the chat clients drop what they were doing for a conversation the user has left

`createChat` and `useChat` do several requests in a row to send a message or to load a conversation. Opening another conversation or destroying the chat between two of them did not stop the rest, so a late answer was applied to whatever was open by then:

- Opening conversation A and then B, with A's responses arriving last, showed A's messages in B and offered A's pending approval. Approving it sent the resume to B.
- Calling `chat.newConversation()` while a message was being sent left `loading` set, so the next `sendMessage()` resolved `false` and that message was dropped. The conversation the abandoned turn created became the current one, and the turn was still submitted with its subscription already closed.
- After `destroy()`, a turn or a load that was starting could still open a subscription that nothing closed, submit the turn, and fire callbacks.
- A resume sent from `onInterrupt` lost its `loading` state when the paused turn finished closing.

`loadConversation()`, `newConversation()` and `destroy()` now end the turn and the load in flight at once, also when they are called from a callback. The turn's `loading` is cleared, a turn that was not submitted yet is not submitted, subscriptions are closed even if they are not confirmed yet, and the pending `sendMessage()` and `loadConversation()` promises resolve. A turn the backend had already accepted is not cancelled. A load that is still the current one rejects on a failed request, as before.

Loading the conversation that is already open keeps a turn that is running in it, with its messages in view, also when the turn ends while its history is read. If the history shows that the turn has ended or waits for approval, `loading` clears: before, a `useChat` reload could miss the turn's last chunk and never accept another message. A message sent while a conversation is loading is no longer removed when its history arrives. `useChat` no longer calls `onLoadingChange(false)` when `loading` was already `false`.

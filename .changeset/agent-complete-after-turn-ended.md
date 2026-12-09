---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

fix(bb-agent): `complete()` settles when the turn finished before it subscribed

`complete()` subscribed to the turn's Realtime channel only when it was called, after `stream()` had already dispatched the turn. A `done`, `error` or `interrupt` chunk published before that subscription reached the server was dropped, and `complete()` waited forever. On AWS a fast turn on the AgentCore Runtime could finish first, so an API method awaiting `complete()` timed out with a 504 and a background job could hang. Locally, any `await` between `stream()` and `complete()` caused the same hang.

Each turn now records its final chunk before publishing it, as a small object under `bb-agent.turn-outcomes/` in the agent's session bucket. `complete()` reads that record, at once and then every 250 ms to 5 seconds, as well as listening on the channel. So it no longer has to be called before the turn ends, and it also settles when its subscription misses the chunk: a subscription that `publish()` couldn't see yet, a refused one, or a socket API Gateway closed (after 10 idle minutes, or 2 hours). If recording fails, `complete()` falls back to the live chunk.

On AWS a new lifecycle rule expires these objects after a day, which is how long `complete()` can find a finished turn. The bucket is versioned, so S3 keeps an expired object as a noncurrent version until the bucket's noncurrent-version retention removes it (90 days by default). This applies to every turn, including turns of an `inferenceOnly` agent that pass no `conversationId`, which stored nothing before. Locally the objects stay in `.cdk-blocks/local/data`.

- Once a turn ended with `done` or an error, calling `complete()` again returns the same result. After an `InterruptError`, calling it again waits for the turn that resumes this one, as the headless approval loop in the README expects.
- `done`, `error` and `interrupt` chunks now carry an optional `dispatchId` naming the `stream()` or `resume()` call they end. `complete()` uses it so the paused turn's interrupt, arriving late, can't settle the wait for the resumed turn. Chunks are still routed by `type`. During a deploy, a runtime still on the previous version publishes chunks without the field, and `complete()` accepts those as before.
- A subscription that can't be opened no longer leaves `complete()` waiting forever: the record delivers the outcome.
- A turn that pauses saves its interrupt to the conversation history before publishing it, so a `resume()` sent as soon as `complete()` rejects no longer writes its approvals ahead of the interrupt they answer.
- `complete()` still has no timeout, because a turn can run for hours. Inside an API method, bound the wait yourself: API Gateway ends a request after about 29 seconds.

On AWS every turn makes one extra S3 PUT before its final chunk, whether or not `complete()` is called. A `complete()` call adds S3 GETs while it waits: 10 in the first 29 seconds, then 12 a minute.

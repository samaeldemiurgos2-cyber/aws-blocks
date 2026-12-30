---
"@aws-cdk-blocks/bb-realtime": patch
"aws-cdk-blocks": patch
---

A Realtime client tries to reconnect within half a second after its WebSocket drops, where it used to wait 1 second, so it misses fewer messages. If that attempt fails it retries as before, with random waits added so clients that are cut off together do not reconnect together. When the server stays unreachable, the client now gives up after 6 attempts with waits of 31 to 48 seconds in total, where it used to give up after 5 attempts with waits of 31 seconds. While a server is down, a single client therefore comes back somewhat later than before: after 1 second of downtime it is connected again after about 1.9 seconds instead of 1.4, after 10 seconds after about 19 seconds instead of 16.

The waits count only the time between attempts. Each attempt adds the time it takes to fail, and as before the client sets no time limit for a connection that stalls without failing.

When two subscriptions on a channel use the same callback function, unsubscribing one no longer silences the other. The function is still called once per message, until every subscription that uses it has unsubscribed.

The subscriptions of a channel share one stored token. A subscribe from a handle that the app kept no longer replaces it with an older one, and a reconnect of the deployed client uses the newest connect token that a subscribe brought.

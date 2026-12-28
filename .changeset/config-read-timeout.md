---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/hosting': patch
---

The read of the app configuration at cold start, and `getSecret()` and `getConfig()` in Hosting's server functions, now give up when AWS does not answer: each attempt ends after 5 seconds, with three attempts in total. Before, the 5-second limit only logged a warning and the request kept waiting, usually until the function timed out. An answer that stops half way also ends after 5 seconds of silence; the configuration read does not retry that one. The error names the read that failed and, for a function in a VPC, points to the route to the service. An answer that takes longer than 5 seconds to start, which was accepted before, now counts as a failed attempt.

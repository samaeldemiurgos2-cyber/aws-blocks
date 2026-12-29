---
"@aws-cdk-blocks/bb-knowledge-base": patch
"aws-cdk-blocks": patch
---

`KnowledgeBase.retrieve()` no longer stays slow for the life of the process after Bedrock throttles it once. Parallel calls run at full speed again 30 seconds after the last throttle; before, five parallel calls could take seconds instead of about 100 ms. While throttling continues, calls are paced as before, and a throttled call is now tried up to four times instead of three. A call that Bedrock throttles on every attempt therefore takes longer to fail.

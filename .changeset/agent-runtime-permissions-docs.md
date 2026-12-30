---
"@aws-cdk-blocks/bb-agent": patch
---

The README now documents the permissions of the Agent's AgentCore Runtime. The Runtime runs as the stack's shared execution role, so the agent loop holds every grant in the stack. A new Permissions section lists the statements the Agent adds to that role, the grants the loop needs that the role already gets from other Blocks, and how to keep an agent apart from the rest of a backend today. Behavior is unchanged.

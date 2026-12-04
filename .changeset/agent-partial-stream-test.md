---
'@aws-cdk-blocks/bb-agent': patch
---
Wait for the actual stream error in the block-streaming test and verify that the subscriber received the buffered partial text before it. Agent behavior is unchanged.

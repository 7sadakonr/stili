---
name: status
description: Show the stili queue, running work, draft PRs and escalations. Use when the user says /stili:status or asks how stili is doing.
allowed-tools: Bash(bun:*)
---

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" status
```

Summarise the output. Read `.stili/memory.md` in the project if the user asks why something was escalated.

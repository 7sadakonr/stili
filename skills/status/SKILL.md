---
name: status
description: Show stili tasks, running work, pull requests and escalations. Use when the user says /stili:status or asks how stili is doing.
allowed-tools: Bash(bun:*)
---

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" status
```

Summarise the output. Read `.stili/memory.md` in the project if the user asks why something was escalated.

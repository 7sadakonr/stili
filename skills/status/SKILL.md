---
name: status
description: Show stili teams, tasks, running work, pull requests and escalations. Use when the user says /stili:status or asks how stili is doing.
allowed-tools: Bash(bun:*)
---

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" status
```

Summarise the output. Read `.stili/memory.md` in the project if the user asks why something was escalated.

Inside Arctri (`ARCTRI_SESSION` is set) with `run` set to `tabs`, AI-team tasks run in worker panes you can see in Arctri. Never use `arctri merge` or `arctri discard` on stili worktrees (`.stili/worktrees`); stili merges them itself.

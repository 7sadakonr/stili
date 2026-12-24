---
name: run
description: Send a task to a stili agent team or solo agent. Use when the user says /stili:run or asks to give a task to stili, a team, or queue a bug for the bug-fixing team.
argument-hint: "<team> <task>"
allowed-tools: Bash(bun:*)
---

The user wrote: $ARGUMENTS

Pick the team from what they wrote. If they named no team, use `auto`: stili picks the models and splits the work itself. The built-in teams are `agent เดี่ยว` (one agent), `ทีมพัฒนา` (lead, writer, tester) and `ทีมแก้บั๊ก` (bug reports, ends with a real pull request). The user may have made others: `bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" status` lists them. If there is no task, ask what it is.

Write a one-line title and a body using only what the user told you, then queue it from the project folder. Keep the heredoc delimiter quoted so the text is never run by the shell:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" run <<'STILI_EOF'
<auto or team name>
<one-line title>
<body, as many lines as needed>
STILI_EOF
```

Do not do the task yourself; the team does. Report the command output.

Inside Arctri (`ARCTRI_SESSION` is set) with `run` set to `tabs`, AI-team tasks run in worker panes you can see in Arctri. Never use `arctri merge` or `arctri discard` on stili worktrees (`.stili/worktrees`); stili merges them itself.

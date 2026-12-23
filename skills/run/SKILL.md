---
name: run
description: Send a task to a stili agent team or solo agent. Use when the user says /stili:run or asks to give a task to stili, a team, or queue a bug for the bug-fixing team.
argument-hint: "<team> <task>"
allowed-tools: Bash(bun:*)
---

The user wrote: $ARGUMENTS

Pick the team from what they wrote. The built-in teams are `agent เดี่ยว` (one agent), `ทีมพัฒนา` (lead, writer, tester) and `ทีมแก้บั๊ก` (bug reports, ends with a real pull request). The user may have made others: `bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" status` lists them. If they named no team, use `ทีมแก้บั๊ก` for a bug report and ask which team otherwise. If there is no task, ask what it is.

Write a one-line title and a body using only what the user told you, then queue it from the project folder. Keep the heredoc delimiter quoted so the text is never run by the shell:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" run <<'STILI_EOF'
<team name>
<one-line title>
<body, as many lines as needed>
STILI_EOF
```

Do not do the task yourself; the team does. Report the command output.

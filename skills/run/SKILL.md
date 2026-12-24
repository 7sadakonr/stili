---
name: run
description: Put a task on the stili board so an open claude picks it up in its own worktree. Use when the user says /stili:run or asks to give a task to stili or queue it.
argument-hint: "<task>"
allowed-tools: Bash(bun:*)
---

The user wrote: $ARGUMENTS

If there is no task, ask what it is. Write a one-line title and a body using only what the user told you, then queue it from the project folder. Keep the heredoc delimiter quoted so the text is never run by the shell:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" run <<'STILI_EOF'
<one-line title>
<body, as many lines as needed>
STILI_EOF
```

Do not do the task now; the board sends it back to an open claude in this project (possibly this one) once it has been idle for a moment. Report the command output.

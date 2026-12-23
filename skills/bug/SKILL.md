---
name: bug
description: Put a bug report into the stili queue for the agent team to fix. Use when the user says /stili:bug or asks to queue a bug for stili.
argument-hint: "<bug description>"
allowed-tools: Bash(bun:*)
---

Bug report from the user: $ARGUMENTS

If it is empty, ask what the bug is. Otherwise write a one-line title and a body (symptoms, reproduce steps, expected behaviour) using only what the user told you, then queue it from the project folder. Keep the heredoc delimiter quoted so the text is never run by the shell:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" bug <<'STILI_EOF'
<one-line title>
<body, as many lines as needed>
STILI_EOF
```

Do not fix the bug yourself; the team does. Report the command output.

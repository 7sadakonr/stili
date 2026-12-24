---
name: add
description: Put a card on the stili board Backlog. Use when the user says /stili:add, or asks to add something to the backlog or the stili board for later ("เพิ่มลง backlog", "จดไว้ทำทีหลัง").
argument-hint: "<task>"
allowed-tools: Bash(bun:*)
---

The user wrote: $ARGUMENTS

Add one card per thing they want done, using only what they told you or what is already established in this conversation. Put in the body what someone who has not seen this conversation needs: the files involved and how to tell it is done. If there is nothing to add, ask what it is.

Run from the project folder, once per card. Keep the heredoc delimiter quoted so the text is never run by the shell:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" add <<'STILI_EOF'
<one-line title>
<body, as many lines as needed>
STILI_EOF
```

Do not do the task yourself. stili picks Backlog cards up on its own when the project is idle, so tell the user that, and report the card ids the command printed.

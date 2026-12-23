---
name: web
description: Open the stili web dashboard that controls agent teams and terminal sessions. Use when the user asks for the stili dashboard, web UI or /stili:web.
allowed-tools: Bash(bun:*)
---

Run this from the current project folder:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" open
```

Give the user the printed URL (it carries a private access token) and say that queued tasks start on their own. `bun "${CLAUDE_PLUGIN_ROOT}/bin/stili.ts" stop` shuts the server down.

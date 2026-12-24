---
name: goal
description: Keep working in this chat until a goal is met, then open a pull request. Use only when the user types /stili:goal.
argument-hint: "<goal>"
---

The user wants this goal met: $ARGUMENTS

stili has seen the command and is making a card for it. Do not start the work yet: reply with one short line saying the card is queued, then end your turn. stili sends the task into this chat with its own git worktree, checks the result when you finish, asks you to continue until it passes, and opens the pull request.

If no stili message arrives, the server is not running: tell the user to run /stili:web.

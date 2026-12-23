import { expect, test } from "bun:test";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, safeCommand } from "../src/policy";

test("safe commands run without asking", () => {
  for (const c of ["ls -la", "git status", "git diff --stat", "bun test cart", "npm run lint", "git add -A && git commit -m 'fix'", "bun test 2>&1 | tail -20"])
    expect([c, safeCommand(c)]).toEqual([c, true]);
});

test("risky or unparseable commands ask", () => {
  for (const c of [
    "git push origin main", "rm -rf .", "curl http://x", "ls; rm a", "ls & rm a", "echo $(whoami)", "echo `id`", "cat a > b",
    "cat /etc/passwd", "cat ~/.ssh/id_rsa", "cat ../secret", "cat \"/etc/passwd\"", "cat $HOME/x", "find . -delete",
    "git -c core.pager=sh log", "git diff --output=x", "git branch -D main", "npm install", "bun run deploy", "ls\nrm a", "grep -r x --file=/etc/hosts",
    "grep -f/etc/hosts x", "cat {/etc/passwd,a}", "cat .?/secret", "cat .*/secret",
  ]) expect([c, safeCommand(c)]).toEqual([c, false]);
});

test("file tools are limited to the worktree and role", () => {
  const root = mkdtempSync(join(tmpdir(), "stili-pol-"));
  symlinkSync("/etc", join(root, "out"));
  const w = { root, canEdit: true, place: "worktree" as const };
  expect(decide("Edit", { file_path: join(root, "a.ts") }, w)).toBe("allow");
  expect(decide("Write", { file_path: join(root, "new/dir/a.ts") }, w)).toBe("allow");
  expect(decide("Edit", { file_path: join(root, "out/hosts") }, w)).toBe("ask");
  expect(decide("Edit", { file_path: join(root, ".git/config") }, w)).toBe("ask");
  expect(decide("Write", { file_path: join(root, ".claude/settings.json") }, w)).toBe("ask");
  expect(decide("Read", { file_path: "/etc/hosts" }, w)).toBe("ask");
  expect(decide("Edit", { file_path: join(root, "a.ts") }, { ...w, canEdit: false })).toBe("deny");
  expect(decide("AskUserQuestion", {}, w)).toBe("ask");
  expect(decide("WebFetch", {}, w)).toBe("ask");
  expect(decide("Edit", { file_path: join(root, ".stili/tasks.json") }, w)).toBe("ask");
  // worktree เองอยู่ใต้ .stili ต้องยังแก้ได้
  const nested = join(root, ".stili/worktrees/x");
  expect(decide("Write", { file_path: join(nested, "a.ts") }, { ...w, root: nested })).toBe("allow");
});

test("in the real folder, commits need approval", () => {
  expect(safeCommand("git add -A", "folder")).toBe(false);
  expect(safeCommand("git commit -m x", "folder")).toBe(false);
  expect(safeCommand("git status && git diff", "folder")).toBe(true);
});

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gate, type Job } from "../src/gate";
import { blockedCommand } from "../src/guard";

const root = "/tmp/stili-arctri";
const ctx = { root, place: "worktree" as const };
const job = (orchestrate: boolean) => ({ root, orchestrate, task: { place: "worktree", mode: "do" } }) as Job;
const call = (tool: string, orchestrate: boolean, input: object = {}) =>
  gate(job(orchestrate), { hook_event_name: "PreToolUse", session_id: "s", tool_name: tool, tool_input: input }, [], [], 3);

test("arctri subcommands that bypass stili are refused", () => {
  for (const sub of ["spawn", "merge", "discard", "send", "close"])
    for (const c of [`arctri ${sub} x`, `/usr/local/bin/arctri ${sub} x`, `bash -c 'arctri ${sub} x'`, `ls && env A=1 arctri ${sub}`])
      expect([c, blockedCommand(c, ctx) !== null]).toEqual([c, true]);
  for (const sub of ["status", "notify", "whoami", "agents", "read", "worktrees", "diff"])
    expect([sub, blockedCommand(`arctri ${sub}`, ctx)]).toEqual([sub, null]);
  expect(call("Bash", false, { command: "arctri merge x" })).toHaveProperty("deny");
});

test("arctri MCP tools that spawn, merge, delete or steer agents are refused", () => {
  for (const orchestrate of [true, false])
    for (const server of ["arctri", "plugin_arctri_arctri"]) {
      for (const name of ["space_create", "space_send", "space_merge", "space_delete", "agent_spawn", "agent_send", "agent_close"]) {
        const g = call(`mcp__${server}__${name}`, orchestrate);
        expect(g && "deny" in g && g.deny).toContain("stili:worker");
      }
      for (const name of ["space_list", "space_diff", "agent_list", "agent_read", "whoami", "notify", "status_set"])
        expect(call(`mcp__${server}__${name}`, orchestrate)).toBeNull();
    }
  expect(call("mcp__other__space_merge", true)).toBeNull();
});

test("PreToolUse matcher covers arctri MCP tools", () => {
  const { hooks } = JSON.parse(readFileSync(join(import.meta.dir, "../hooks/hooks.json"), "utf8"));
  const match = new RegExp(`^(?:${hooks.PreToolUse[0].matcher})$`);
  for (const tool of ["mcp__arctri__space_merge", "mcp__plugin_arctri_arctri__space_merge", "Agent", "Bash", "Edit", "Write", "NotebookEdit"])
    expect([tool, match.test(tool)]).toEqual([tool, true]);
  expect(match.test("Read")).toBe(false);
});

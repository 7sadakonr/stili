import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAgent, childEnv, type AgentEvent, type AgentOptions } from "../src/agent";
import { saveConfig } from "../src/store";

// claude จำลองที่พูด protocol stream-json
const FAKE = `#!/usr/bin/env bun
const out = (o) => console.log(JSON.stringify(o));
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.type === "user") {
    if (m.message.content === "race") { globalThis.race = true; out({ type: "assistant", message: { content: [{ type: "text", text: "คิดอยู่" }] } }); continue; }
    if (m.message.content === "hang") { out({ type: "assistant", message: { content: [{ type: "text", text: "คิดอยู่" }] } }); continue; }
    if (m.message.content === "limit") {
      out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 2000000000 } });
      out({ type: "result", subtype: "success", is_error: true, result: "usage limit" });
      continue;
    }
    out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } });
  }
  if (m.type === "control_response") out({ type: "result", subtype: "success", session_id: "sess-1", result: "got " + m.response.response.behavior + " " + process.argv.slice(2).includes("--resume") + " " + process.env.STILI_AGENT });
  if (m.request?.subtype === "interrupt" && globalThis.race) out({ type: "result", subtype: "success", result: "ตอบจบแล้ว" });
  else if (m.request?.subtype === "interrupt") out({ type: "result", subtype: "error_during_execution", is_error: true });
}
`;

function agent(events: AgentEvent[] = [], extra: Partial<AgentOptions> = {}) {
  const bin = join(mkdtempSync(join(tmpdir(), "stili-ag-")), "claude");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  return new ClaudeAgent({
    role: "worker", cwd: tmpdir(), model: "haiku", compact: 400000, system: "",
    onEvent: (e) => events.push(e), onTool: async (r) => ({ behavior: "allow", updatedInput: r.input }),
    ...extra,
  }, bin);
}

test("ask answers permission requests and returns the result", async () => {
  const a = agent();
  expect(await a.ask("go")).toBe("got allow false 1");
  a.kill();
});

test("resume passes the saved session and reports the current one", async () => {
  let saved = "";
  const a = agent([], { resume: "old", onSession: (id) => (saved = id) });
  expect(await a.ask("go")).toBe("got allow true 1");
  expect(saved).toBe("sess-1");
  a.kill();
});

test("interrupt keeps the ask open until the next user message finishes", async () => {
  const events: AgentEvent[] = [];
  const a = agent(events);
  let result = "";
  const p = a.ask("hang").then((r) => (result = r));
  while (!events.some((e) => e.kind === "text")) await Bun.sleep(10);
  a.interrupt();
  while (a.busy) await Bun.sleep(10);
  expect(result).toBe("");
  expect(a.paused).toBe(true);
  a.say("ทำต่อ");
  expect(await p).toContain("got allow");
  a.kill();
});

test("an answer that finished while stop was pressed is used, not dropped", async () => {
  const events: AgentEvent[] = [];
  const a = agent(events);
  const p = a.ask("race");
  while (!events.some((e) => e.kind === "text")) await Bun.sleep(10);
  a.interrupt();
  expect(await p).toBe("ตอบจบแล้ว");
  a.kill();
});

test("kill rejects a waiting ask", async () => {
  const a = agent();
  const p = a.ask("hang");
  a.kill();
  expect(p).rejects.toThrow("ถูกหยุด");
});

test("claudeConfigDir in config.json overrides the inherited CLAUDE_CONFIG_DIR", () => {
  const saved = { home: process.env.STILI_HOME, dir: process.env.CLAUDE_CONFIG_DIR };
  process.env.STILI_HOME = mkdtempSync(join(tmpdir(), "stili-cfg-"));
  process.env.CLAUDE_CONFIG_DIR = "/inherited";
  try {
    expect(childEnv().CLAUDE_CONFIG_DIR).toBe("/inherited");
    saveConfig({ claudeConfigDir: "~/.claude-2" });
    expect(childEnv().CLAUDE_CONFIG_DIR).toBe(join(homedir(), ".claude-2"));
  } finally {
    for (const [k, v] of [["STILI_HOME", saved.home], ["CLAUDE_CONFIG_DIR", saved.dir]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a rejected rate limit is reported with its reset time", async () => {
  const a = agent();
  await expect(a.ask("limit")).rejects.toMatchObject({ until: 2000000000_000 });
  a.kill();
});

test("background agents never inherit the Arctri tab", () => {
  const home = process.env.STILI_HOME;
  process.env.STILI_HOME = mkdtempSync(join(tmpdir(), "stili-cfg-"));
  const keys = ["ARCTRI_SESSION", "ARCTRI_MCP_URL", "ARCTRI_MCP_TOKEN", "ARCTRI_PLUGIN_DIR"];
  const saved = keys.map((k) => process.env[k]);
  try {
    for (const k of keys) process.env[k] = "x";
    expect(Object.keys(childEnv()).filter((k) => k.startsWith("ARCTRI_"))).toEqual([]);
  } finally {
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    if (home === undefined) delete process.env.STILI_HOME;
    else process.env.STILI_HOME = home;
  }
});

import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAgent, type AgentEvent } from "../src/agent";

// claude จำลองที่พูด protocol stream-json
const FAKE = `#!/usr/bin/env bun
const out = (o) => console.log(JSON.stringify(o));
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.type === "user") {
    if (m.message.content === "hang") { out({ type: "assistant", message: { content: [{ type: "text", text: "คิดอยู่" }] } }); continue; }
    out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } });
  }
  if (m.type === "control_response") out({ type: "result", subtype: "success", result: "got " + m.response.response.behavior });
  if (m.request?.subtype === "interrupt") out({ type: "result", subtype: "error_during_execution", is_error: true });
}
`;

function agent(events: AgentEvent[] = []) {
  const bin = join(mkdtempSync(join(tmpdir(), "stili-ag-")), "claude");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  return new ClaudeAgent({
    role: "worker", cwd: tmpdir(), model: "haiku", compact: 400000, system: "",
    onEvent: (e) => events.push(e), onTool: async (r) => ({ behavior: "allow", updatedInput: r.input }),
  }, bin);
}

test("ask answers permission requests and returns the result", async () => {
  const a = agent();
  expect(await a.ask("go")).toBe("got allow");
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
  a.say("ทำต่อ");
  expect(await p).toBe("got allow");
  a.kill();
});

test("kill rejects a waiting ask", async () => {
  const a = agent();
  const p = a.ask("hang");
  a.kill();
  expect(p).rejects.toThrow("ถูกหยุด");
});

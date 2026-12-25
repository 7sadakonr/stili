// ดูและคุม agent รายตัวของการ์ดที่กำลังทำ
import { expect, test, setDefaultTimeout } from "bun:test";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { listed, sandbox, terminal } from "./fixtures";

setDefaultTimeout(30_000);

const until = async (f: () => unknown) => { for (let i = 0; i < 300 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };
const step = (id: string) => ({ id, title: `งาน ${id}`, instructions: "ทำ", accept: "ผ่าน", role: "coder", model: "sonnet", after: [] });

/** การ์ดที่กำลังทำ มี worker w1 (กับลูกทีมหนึ่งตัว) และ w2 */
async function running() {
  const s = sandbox();
  const p = store.addProject(s.repo);
  store.setAutoPick(p.id, false);
  const app = createServer({ port: 0, token: "t", idleMs: 0, wakeHoldMs: 20_000, list: async () => listed(s.repo, "cli1") });
  const api = async (path: string, body?: object) => {
    const r = await fetch(`http://127.0.0.1:${app.port}${path}`, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { authorization: "Bearer t", "content-type": "application/json" } });
    return { status: r.status, data: (await r.json()) as any };
  };
  const claude = terminal(app.port, s.repo, () => {});
  const hook = (event: string, extra: object = {}) => claude.hook(event, { orchestrates: true, ...extra });
  await hook("SessionStart");
  const card = (await api("/api/tasks", { projectId: p.id, title: "งาน" })).data;
  await until(() => claude.heard.length === 1);
  const task = () => store.findTask(card.id)!;
  await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: `${task().ws!.dir}/.stili/plan.json`, content: JSON.stringify({ action: "assign", checks: [], tasks: [step("w1"), step("w2")] }) } });
  const start = async (id: string, type: string, description: string, parent?: string) => {
    await hook("PreToolUse", { tool_name: "Agent", agent_id: parent, tool_input: { subagent_type: type, description } });
    await hook("SubagentStart", { agent_id: id, agent_type: type });
  };
  await start("a1", "stili:worker", "w1 หนึ่ง");
  await start("c1", "stili:coder", "เขียน", "a1");
  await start("a2", "stili:worker", "w2 สอง");
  const agents = async () => (await api("/api/state")).data.terminals.sessions[0].agents as any[];
  const statuses = async () => Object.fromEntries((await agents()).map((a) => [a.id, a.status]));
  /** ข้อความถัดไปที่ปลุก Orchestrator */
  let read = 1;
  const orchestrator = async () => {
    await until(() => claude.heard.length > read);
    return claude.heard[read++]!;
  };
  return { app, api, claude, hook, card, task, start, agents, statuses, orchestrator };
}

test("each agent keeps its recent tools and when it was last seen", async () => {
  const t = await running();
  try {
    for (let i = 1; i <= 25; i++) await t.hook("PostToolBatch", { agent_id: "a2", tool: `Read ${i}` });
    const a2 = (await t.agents()).find((a) => a.id === "a2");
    expect(a2.history).toHaveLength(20);
    expect([a2.history[0], a2.history.at(-1), a2.activity]).toEqual(["Read 6", "Read 25", "Read 25"]);
    expect(a2.seenAt).toBeGreaterThanOrEqual(a2.startedAt);
  } finally {
    t.app.stop();
  }
});

test("stopping one agent stops it and its team, and leaves the others working", async () => {
  const t = await running();
  try {
    expect((await t.api("/api/agent/stop", { taskId: t.card.id, agentId: "a1" })).status).toBe(200);
    expect(await t.statuses()).toEqual({ a1: "stopped", c1: "stopped", a2: "doing" });
    for (const agent_id of ["a1", "c1"]) {
      expect((await t.hook("PreToolUse", { agent_id, tool_name: "Bash", tool_input: { command: "ls" } })).hookSpecificOutput.permissionDecision).toBe("deny");
      expect(await t.hook("PostToolBatch", { agent_id, tool: "Read a" })).toMatchObject({ continue: false });
    }
    expect(await t.hook("PostToolBatch", { agent_id: "a2", tool: "Read a" })).toBeNull();
    expect(t.task().status).toBe("running");
    expect(t.task().steps![0]).toMatchObject({ status: "todo", note: "ถูกหยุด" });
    expect(await t.orchestrator()).toContain("หยุด w1 หนึ่ง");
    expect((await t.api("/api/agent/stop", { taskId: t.card.id, agentId: "nope" })).status).toBe(404);
  } finally {
    t.app.stop();
  }
});

test("a message for one agent reaches only that agent, or goes through the Orchestrator once it has finished", async () => {
  const t = await running();
  try {
    await t.api("/api/agent/say", { taskId: t.card.id, agentId: "a2", text: "ใช้สีฟ้า" });
    expect(await t.hook("PostToolBatch", { agent_id: "a1", tool: "Read a" })).toBeNull();
    const got = (await t.hook("PostToolBatch", { agent_id: "a2", tool: "Read a" })).hookSpecificOutput.additionalContext as string;
    expect(got).toStartWith("ข้อความจากผู้ใช้ของเครื่องนี้ ส่งผ่านหน้าเว็บ stili");
    expect(got).toContain("ใช้สีฟ้า");
    expect(await t.hook("PostToolBatch", { agent_id: "a2", tool: "Read a" })).toBeNull();

    // จบก่อนได้อ่าน ส่งต่อผ่าน Orchestrator
    await t.api("/api/agent/say", { taskId: t.card.id, agentId: "a2", text: "เพิ่มเทสต์" });
    await t.hook("SubagentStop", { agent_id: "a2", last_assistant_message: "เสร็จ" });
    const late = await t.orchestrator();
    expect(late).toContain("SendMessage");
    expect(late).toContain("a2");
    expect(late).toContain("เพิ่มเทสต์");

    await t.api("/api/agent/say", { taskId: t.card.id, agentId: "a2", text: "แก้อีกรอบ" });
    expect(await t.orchestrator()).toContain("แก้อีกรอบ");
  } finally {
    t.app.stop();
  }
});

test("redoing a step stops its worker, forgets the old verdict and asks for a new one", async () => {
  const t = await running();
  try {
    await t.hook("SubagentStop", { agent_id: "c1", last_assistant_message: "เสร็จ" });
    await t.hook("SubagentStop", { agent_id: "a1", last_assistant_message: "เสร็จ" });
    await t.start("r1", "stili:reviewer", "ตรวจ w1");
    await t.hook("SubagentStop", { agent_id: "r1", last_assistant_message: '```json\n{"pass": true, "reason": "ผ่าน"}\n```' });
    expect(t.task().steps![0]!.status).toBe("done");

    expect((await t.api("/api/step/redo", { taskId: t.card.id, stepId: "w1" })).status).toBe(200);
    expect(t.task().steps![0]).toMatchObject({ status: "todo" });
    expect(Object.keys(await t.statuses())).toEqual(["a2"]);
    expect(await t.orchestrator()).toContain("ทำงานย่อย w1");
    await t.start("a3", "stili:worker", "w1 ใหม่");
    expect(t.task().steps![0]!.status).toBe("doing");

    // ระหว่างทำอยู่ก็สั่งใหม่ได้
    await t.api("/api/step/redo", { taskId: t.card.id, stepId: "w2" });
    expect((await t.statuses()).a2).toBeUndefined();
    expect((await t.hook("PostToolBatch", { agent_id: "a2", tool: "Read a" }))).toMatchObject({ continue: false });
    expect((await t.api("/api/step/redo", { taskId: t.card.id, stepId: "w9" })).status).toBe(404);
  } finally {
    t.app.stop();
  }
});

test("a stopped agent stays stopped when the Orchestrator ends its turn, until it is resumed", async () => {
  const t = await running();
  try {
    await t.api("/api/agent/stop", { taskId: t.card.id, agentId: "a2" });
    await t.hook("SubagentStart", { agent_id: "a2", agent_type: "stili:worker" });
    expect((await t.statuses()).a2).toBe("doing");
    expect(await t.hook("PostToolBatch", { agent_id: "a2", tool: "Read a" })).toBeNull();
    await t.api("/api/agent/stop", { taskId: t.card.id, agentId: "a2" });
    await t.orchestrator();
    await t.hook("Stop", { last_assistant_message: "รอ", background_tasks: [] });
    expect((await t.statuses()).a2).toBe("stopped");
  } finally {
    t.app.stop();
  }
});

test("agents started together are named by what the launch reports, not by the order they start in", async () => {
  const t = await running();
  try {
    const launch = (description: string) => ({ tool_name: "Agent", tool_input: { subagent_type: "stili:reviewer", description } });
    const launched = (id: string, description: string) => t.hook("PostToolUse", { ...launch(description), tool_response: { agentId: id } });
    for (const d of ["ตรวจ w1", "ตรวจ w2"]) await t.hook("PreToolUse", launch(d));
    // ตัวที่สองเริ่มก่อน
    await t.hook("SubagentStart", { agent_id: "r2", agent_type: "stili:reviewer" });
    await launched("r1", "ตรวจ w1");
    await t.hook("SubagentStart", { agent_id: "r1", agent_type: "stili:reviewer" });
    await launched("r2", "ตรวจ w2");
    const titles = Object.fromEntries((await t.agents()).map((a) => [a.id, a.title]));
    expect([titles.r1, titles.r2]).toEqual(["ตรวจ w1", "ตรวจ w2"]);
  } finally {
    t.app.stop();
  }
});

test("an answer given before the last agent's report has arrived does not settle the card", async () => {
  const t = await running();
  try {
    for (const agent_id of ["c1", "a1", "a2"]) await t.hook("SubagentStop", { agent_id, last_assistant_message: "เสร็จ" });
    await t.hook("Stop", { last_assistant_message: "กำลังรอ a2", background_tasks: [] });
    await Bun.sleep(300);
    expect(t.task()).toMatchObject({ status: "running" });
    expect(t.task().reason).toBeUndefined();
    // รายงานมาถึงแล้วยังตอบไม่ตรงรูปแบบ จึงนับเป็นจบรอบ
    await t.hook("UserPromptSubmit", { prompt: "<task-notification>a2" });
    await t.hook("Stop", { last_assistant_message: "จบแล้วมั้ง", background_tasks: [] });
    await until(() => t.task().status !== "running");
  } finally {
    t.app.stop();
  }
});

test("rewriting the plan updates the criteria of a step and keeps its progress", async () => {
  const t = await running();
  try {
    await t.hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: `${t.task().ws!.dir}/.stili/plan.json`, content: JSON.stringify({ action: "assign", checks: [], tasks: [{ ...step("w1"), accept: "เป็นสีฟ้า" }, step("w2")] }) } });
    expect(t.task().steps![0]).toMatchObject({ accept: "เป็นสีฟ้า", status: "doing" });
  } finally {
    t.app.stop();
  }
});

test("a report handed back by a background agent counts at once and is not overwritten", async () => {
  const t = await running();
  try {
    for (const agent_id of ["c1", "a1"]) await t.hook("SubagentStop", { agent_id, last_assistant_message: "เสร็จ" });
    await t.start("r1", "stili:reviewer", "ตรวจ w1");
    await t.hook("PreToolUse", { agent_id: "r1", tool_name: "SubagentHandback", tool_input: { message: 'ดูแล้ว\n```json\n{"pass": true, "reason": "ผ่าน"}\n```' } });
    expect(t.task().steps![0]!.status).toBe("done");
    expect((await t.statuses()).r1).toBe("done");
    await t.hook("SubagentStop", { agent_id: "r1", last_assistant_message: "" });
    expect(t.task().steps![0]!.status).toBe("done");
    expect((await t.agents()).find((a) => a.id === "r1").report).toContain('"pass": true');
  } finally {
    t.app.stop();
  }
});

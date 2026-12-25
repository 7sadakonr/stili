// การ์ดใน claude ที่เปิดอยู่: ส่งงาน กู้ตัวเอง และเก็บกวาด
import { expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { done, listed, sandbox, sh, terminal, type Reply } from "./fixtures";

setDefaultTimeout(30_000);

const until = async (f: () => unknown) => { for (let i = 0; i < 300 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };
const task = (id: string) => store.findTask(id)!;

type Opts = Partial<Parameters<typeof createServer>[0]>;
function setup(opts: Opts = {}, config: Partial<store.Config> = {}) {
  const s = sandbox();
  store.saveConfig(config);
  const p = store.addProject(s.repo);
  store.setAutoPick(p.id, false);
  const sessions = new Set<string>();
  const app = createServer({ port: 0, token: "t", idleMs: 0, graceMs: 0, wakeHoldMs: 20_000, list: async () => listed(s.repo, ...sessions), ...opts });
  const api = async (path: string, body?: object) =>
    (await (await fetch(`http://127.0.0.1:${app.port}${path}`, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { authorization: "Bearer t", "content-type": "application/json" } })).json()) as any;
  const open = (sid = "cli1", reply: Reply = () => {}) => {
    sessions.add(sid);
    const claude = terminal(app.port, s.repo, reply, { sid });
    return { ...claude, close: () => { sessions.delete(sid); return claude.close(); } };
  };
  const add = async (title = "งาน", extra: object = {}): Promise<store.Task> => api("/api/tasks", { projectId: p.id, title, ...extra });
  return { ...s, p, app, api, add, open, sessions };
}

test("a card waits until claude has been quiet for a while, unless started by hand", async () => {
  const t = setup({ idleMs: 3_600_000 });
  try {
    const claude = t.open();
    const card = await t.add();
    await Bun.sleep(600);
    t.app.tick();
    expect(task(card.id).status).toBe("queued");
    await t.api("/api/tasks/move", { taskId: card.id, to: "running" });
    await until(() => claude.heard.length === 1);
    expect(task(card.id)).toMatchObject({ status: "running", session: "cli1" });
  } finally {
    t.app.stop();
  }
});

test("one claude takes one card at a time, and the next claude continues a closed one's work", async () => {
  const t = setup();
  try {
    const first = t.open("cli1", (_m, dir) => { writeFileSync(join(dir, "half.txt"), "x"); });
    const a = await t.add("หนึ่ง");
    const b = await t.add("สอง");
    await until(() => first.heard.length === 1);
    await Bun.sleep(300);
    t.app.tick();
    expect([task(a.id).status, task(b.id).status]).toEqual(["running", "queued"]);
    const dir = task(a.id).ws!.dir;
    await first.close();
    expect(task(a.id)).toMatchObject({ status: "queued" });
    const second = t.open("cli2");
    await until(() => { t.app.tick(); return second.heard.length === 1; });
    expect(second.dirs[0]).toBe(dir);
    expect(second.heard[0]).toContain("งานนี้เคยเริ่มแล้ว");
    expect(existsSync(join(dir, "half.txt"))).toBe(true);
    expect(task(a.id)).toMatchObject({ status: "running", session: "cli2" });
  } finally {
    t.app.stop();
  }
});

test("a running card whose claude vanished without saying goes back to the queue", async () => {
  const t = setup();
  try {
    const claude = t.open();
    const card = await t.add();
    await until(() => claude.heard.length === 1);
    t.sessions.clear();
    const page = new AbortController();
    await until(async () => {
      await fetch(`http://127.0.0.1:${t.app.port}/api/stream`, { headers: { authorization: "Bearer t" }, signal: page.signal });
      t.app.tick();
      return task(card.id).status === "queued";
    });
    page.abort();
    expect(task(card.id).session).toBeUndefined();
  } finally {
    t.app.stop();
  }
}, 60_000);

test("talking about something else in the chat holding a card is not the card's answer", async () => {
  const t = setup();
  try {
    const claude = t.open();
    const card = await t.add();
    await until(() => claude.heard.length === 1);
    await claude.hook("UserPromptSubmit", { prompt: "ช่วยอธิบายไฟล์นี้หน่อย" });
    await claude.hook("Stop", { last_assistant_message: "ไฟล์นี้คือ...", background_tasks: [] });
    await Bun.sleep(200);
    expect(task(card.id)).toMatchObject({ status: "running" });
    expect(task(card.id).reason).toBeUndefined();
    await claude.hook("Stop", { last_assistant_message: done(), background_tasks: [] });
    await until(() => ["done", "pr"].includes(task(card.id).status));
  } finally {
    t.app.stop();
  }
});

test("the Orchestrator must start subagents in the background, and a stopped one is shown as stopped", async () => {
  const t = setup();
  try {
    const claude = t.open();
    const hook = (event: string, extra: object = {}) => claude.hook(event, { orchestrates: true, ...extra });
    await hook("SessionStart");
    const card = await t.add();
    await until(() => claude.heard.length === 1);
    const step = { id: "w1", title: "งาน", instructions: "ทำ", accept: "ผ่าน", role: "coder", model: "sonnet", after: [] };
    await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: `${task(card.id).ws!.dir}/.stili/plan.json`, content: JSON.stringify({ action: "assign", checks: [], tasks: [step] }) } });
    const spawn = (background?: boolean) => hook("PreToolUse", { tool_name: "Agent", tool_input: { subagent_type: "stili:worker", description: "w1 งาน", run_in_background: background } });
    expect((await spawn(false)).hookSpecificOutput.permissionDecisionReason).toContain("background");
    expect(await spawn(true)).toBeFalsy();
    await hook("SubagentStart", { agent_id: "a1", agent_type: "stili:worker" });
    expect(task(card.id).steps![0]!.status).toBe("doing");
    await hook("PreToolUse", { tool_name: "TaskStop", tool_input: { task_id: "a1" } });
    expect(task(card.id).steps![0]).toMatchObject({ status: "todo", note: "ถูกหยุด" });
    expect((await t.api("/api/state")).terminals.sessions[0].agents).toMatchObject([{ id: "a1", status: "stopped" }]);
    // สร้างตัวใหม่แทนได้
    expect(await spawn(true)).toBeFalsy();
  } finally {
    t.app.stop();
  }
});

test("a silent agent is restarted twice, then the card waits for a person", async () => {
  // 0.006 นาที = 360ms
  const t = setup({}, { stallMinutes: 0.006, unattended: false });
  try {
    const claude = t.open();
    const card = await t.add();
    await until(() => claude.heard.length === 1);
    await claude.hook("PreToolUse", { tool_name: "Agent", tool_input: { description: "ลูกทีม 1" } });
    await claude.hook("SubagentStart", { agent_id: "a1", agent_type: "general-purpose" });
    for (const n of [1, 2]) {
      await until(() => { t.app.tick(); return task(card.id).stalls === n; });
    }
    await until(() => claude.heard.some((m) => m.includes("TaskStop") && m.includes("a1")));
    await until(() => { t.app.tick(); return task(card.id).status === "escalated"; });
    expect(task(card.id).reason).toContain("ลูกทีม 1");
    expect(task(card.id).awaiting).toBe("cli");
  } finally {
    t.app.stop();
  }
});

test("a nearly full disk holds new cards and says so", async () => {
  const t = setup({}, { minFreeGb: 1e9 });
  try {
    const claude = t.open();
    const card = await t.add();
    await Bun.sleep(600);
    t.app.tick();
    expect(task(card.id).status).toBe("queued");
    expect(claude.heard).toEqual([]);
    expect((await t.api("/api/state")).lowDisk).toBeGreaterThan(0);
    store.saveConfig({ minFreeGb: 0 });
    await until(() => { t.app.tick(); return claude.heard.length === 1; });
  } finally {
    t.app.stop();
  }
});

test("worktrees of closed cards are removed, open and unsaved ones stay", async () => {
  const t = setup();
  try {
    const claude = t.open("cli1", () => done());
    const finish = async (title: string) => {
      const card = await t.add(title);
      await until(() => { t.app.tick(); return ["done", "pr"].includes(task(card.id).status); });
      return task(card.id);
    };
    const clean = await finish("สะอาด"), dirty = await finish("ค้าง"), open = await finish("ยังเปิด");
    writeFileSync(join(dirty.ws!.dir, "draft.txt"), "ค้าง");
    for (const c of [clean, dirty]) await t.api("/api/tasks/move", { taskId: c.id, to: "closed" });
    await t.app.sweep();
    expect([clean, dirty, open].map((c) => existsSync(c.ws!.dir))).toEqual([false, true, true]);
    expect(sh(t.repo, "git", "branch", "--list", clean.ws!.branch!)).toContain(clean.ws!.branch!);
    expect(claude.heard.length).toBe(3);
  } finally {
    t.app.stop();
  }
});

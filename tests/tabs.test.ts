import { expect, test, setDefaultTimeout } from "bun:test";
import { join } from "node:path";
import type { AgentOptions } from "../src/agent";
import { createServer } from "../src/server";
import { Terminals } from "../src/sessions";
import * as store from "../src/store";
import { sandbox } from "./fixtures";

setDefaultTimeout(30_000);

const until = async (f: () => Promise<boolean> | boolean) => { for (let i = 0; i < 300 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };
const block = (v: object) => `\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;

/** server แบบ tabs กับ claude ที่ผู้ใช้คุยเอง (own) และแท็บคนงาน (w1) */
async function setup(graceMs = 60_000, config: Partial<store.Config> = { run: "tabs" }) {
  const { repo } = sandbox();
  store.saveConfig(config);
  const p = store.addProject(repo);
  const spawned: string[] = [];
  const agent = (o: AgentOptions) => (spawned.push(o.role), { busy: false, ask: () => new Promise<string>(() => {}), say() {}, interrupt() {}, kill() {} });
  const sessions = [{ sessionId: "own", cwd: repo, pid: 1, kind: "interactive", status: "idle" }, { sessionId: "w1", cwd: repo, pid: 2, kind: "interactive", status: "idle" }];
  const s = createServer({ port: 0, token: "secret", wakeHoldMs: 20_000, graceMs, list: async () => sessions, deps: { agent } });
  const base = `http://127.0.0.1:${s.port}`;
  const post = async (path: string, body: object) => (await (await fetch(base + path, { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const state = async () => (await (await fetch(`${base}/api/state`, { headers: { authorization: "Bearer secret" } })).json()) as any;
  const hook = async (sid: string, event: string, extra: object = {}) =>
    (await post("/api/hook", { hook_event_name: event, session_id: sid, cwd: repo, orchestrates: true, worker: sid === "w1", ...extra })).output;
  // ตัวรอที่ยังค้างถูกตัดตอนปิด server ไม่ใช่ความล้มเหลวของเทสต์
  const wake = (sid: string) => (post("/api/wake", { session_id: sid, cwd: repo, orchestrates: true, worker: sid === "w1" }) as Promise<{ message: string | null }>).catch(() => ({ message: null }));
  const watch = new AbortController();
  await fetch(`${base}/api/stream`, { headers: { authorization: "Bearer secret" }, signal: watch.signal });
  /** เชื่อม session แล้วคืนตัวรอข้อความ */
  const link = async (sid: string) => {
    const woken = wake(sid);
    await until(async () => (await state()).terminals.sessions.find((x: any) => x.sessionId === sid)?.linked);
    return { woken };
  };
  const add = (body: object = {}) => post("/api/tasks", { projectId: p.id, title: "ตะกร้า", ...body });
  const task = () => store.allTasks()[0]!;
  return { s, repo, p, post, state, hook, link, add, task, spawned, base, close: () => { watch.abort(); s.stop(); } };
}

test("tabs mode: a worker tab comes first; a busy one makes cards wait", async () => {
  const t = await setup(0);
  try {
    const { woken } = await t.link("w1");
    await t.add({ model: "opus" });
    expect((await woken).message).toContain("stili:worker");
    expect(t.task()).toMatchObject({ status: "running", session: "w1", seenBy: "w1", background: false });
    await t.add({ title: "ใบที่สอง" });
    await Bun.sleep(1300);
    expect(store.allTasks().find((x) => x.title === "ใบที่สอง")!.status).toBe("queued");
    expect(t.spawned).toEqual([]);
    expect((await t.state()).terminals.sessions.map((x: any) => [x.sessionId, x.worker]).sort()).toEqual([["own", false], ["w1", true]]);
    // ทีมเบื้องหลังยังใช้ได้เมื่อเลือกเอง
    await t.add({ title: "เบื้องหลัง", background: true });
    await until(() => t.spawned.length > 0);
  } finally {
    t.close();
  }
});

test("tabs mode: with no worker tab the card runs in the background, not in the user's own chat", async () => {
  const t = await setup(0);
  try {
    await t.link("own");
    await t.add();
    await until(() => t.spawned.length > 0);
    expect(t.task()).toMatchObject({ status: "running" });
    expect(t.task().session).toBeUndefined();
  } finally {
    t.close();
  }
});

test("tabs mode: work started in the background continues in a worker with the whole brief", async () => {
  const t = await setup();
  try {
    await t.add({ body: "เพิ่มตะกร้า" });
    store.updateTask(t.task().id, { sessions: { advisor: "old" }, summary: { doing: "-", result: "ทำ add แล้ว", failed: "-" }, followup: { member: "advisor", text: "ทำ remove ต่อ" } });
    const { woken } = await t.link("w1");
    const message = (await woken).message!;
    for (const part of ["เพิ่มตะกร้า", "งานนี้เคยเริ่มแล้ว", "ทำ add แล้ว", "ทำ remove ต่อ"]) expect(message).toContain(part);
  } finally {
    t.close();
  }
});

test("tabs mode: plan waits for approval in the same worker, goal opens cards", async () => {
  const t = await setup();
  try {
    const first = await t.link("w1");
    await t.add({ mode: "plan" });
    expect((await first.woken).message).toContain("โหมดวางแผน");
    const dir = t.task().ws!.dir;
    const step = { id: "w1", title: "API", instructions: "ทำ", accept: "ผ่าน", role: "coder", model: "sonnet", after: [] };
    await t.hook("w1", "PreToolUse", { tool_name: "Write", tool_input: { file_path: join(dir, ".stili", "plan.json"), content: JSON.stringify({ action: "assign", tasks: [step] }) } });
    const denied = await t.hook("w1", "PreToolUse", { tool_name: "Agent", tool_input: { subagent_type: "stili:worker", description: "w1 API" } });
    expect(denied.hookSpecificOutput.permissionDecisionReason).toContain("โหมดวางแผน");
    const second = t.link("w1");
    await t.hook("w1", "Stop", { last_assistant_message: block({ action: "done", title: "แผน", summary: "หนึ่งงาน" }), background_tasks: [] });
    await until(() => t.task().awaiting === "plan");
    const { woken } = await second;
    await t.post("/api/tasks/move", { taskId: t.task().id, to: "queued" });
    expect((await woken).message).toContain("แผนได้รับอนุมัติ");
    expect(t.task()).toMatchObject({ mode: "do", status: "running" });
    expect(t.task().steps!.map((x) => x.id)).toEqual(["w1"]);
    await t.post("/api/stop", { taskId: t.task().id });

    const goal = t.link("w1");
    await t.add({ title: "เป้าหมาย", mode: "goal" });
    expect((await (await goal).woken).message).toContain('"action":"cards"');
    await t.hook("w1", "Stop", { last_assistant_message: block({ action: "cards", cards: [{ id: "1", title: "การ์ดแรก", body: "x" }, { id: "2", title: "การ์ดสอง", body: "y", after: ["1"] }] }), background_tasks: [] });
    await until(() => store.allTasks().some((x) => x.title === "การ์ดสอง"));
    expect(store.allTasks().find((x) => x.title === "เป้าหมาย")!.status).toBe("closed");
  } finally {
    t.close();
  }
});

test("the board is readable and controllable from the terminal", async () => {
  const t = await setup();
  store.writeJson(join(store.home(), "server.json"), { pid: process.pid, port: t.s.port, token: "secret" });
  const cli = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "bin", "stili.ts"), ...args], { cwd: t.repo, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return (await p.exited) ? `ERR ${err}` : out;
  };
  try {
    expect(await cli("add", "แก้บั๊ก", "รายละเอียด")).toContain("REP-1");
    expect(await cli("ls")).toContain("Backlog");
    expect(await cli("start", "rep-1")).toContain("เข้าคิวแล้ว");
    expect(await cli("ls")).toContain("รอคิว");
    const { woken } = await t.link("w1");
    expect((await woken).message).toContain("แก้บั๊ก");
    expect(await cli("ls")).toContain("คนงาน 1");
    expect(await cli("asks")).toContain("ไม่มีคำขอ");
    // คนงานรอคำตอบจาก terminal ได้แม้ไม่ได้เปิดหน้าเว็บ
    const asked = t.hook("w1", "PermissionRequest", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "สีอะไร" }] } });
    await until(async () => (await t.state()).terminals.questions.length === 1);
    expect(await cli("asks")).toContain("สีอะไร");
    const n = (await t.state()).terminals.questions[0].id.slice(1);
    expect(await cli("yes", n)).toContain("ตอบในแท็บคนงาน");
    expect(await cli("no", n, "ไม่ต้อง")).toContain("ตอบในแท็บคนงาน");
    await t.post("/api/term/answer", { id: `t${n}`, allow: false });
    await asked;
    const later = t.hook("w1", "PermissionRequest", { tool_name: "mcp__x__y", tool_input: {} });
    await until(async () => (await t.state()).terminals.questions.length === 1);
    expect(await cli("no", (await t.state()).terminals.questions[0].id.slice(1), "ห้าม")).toContain("ไม่อนุมัติแล้ว");
    expect((await later).hookSpecificOutput.decision).toEqual({ behavior: "deny", message: "ห้าม" });
    const next = t.link("w1");
    expect(await cli("say", "REP-1", "เพิ่มเทสต์")).toContain("ส่งแล้ว");
    expect((await (await next).woken).message).toContain("เพิ่มเทสต์");
    expect(await cli("stop", "REP-1")).toContain("หยุดแล้ว");
    expect(t.task().status).toBe("stopped");
    expect(await cli("done", "REP-1")).toContain("ปิดการ์ดแล้ว");
    expect(await cli("ls")).not.toContain("REP-1");
    expect(await cli("ls", "-a")).toContain("เสร็จ");
    expect(await cli("start", "REP-9")).toContain("ไม่พบการ์ด");
  } finally {
    t.close();
  }
});

test("stili work opens a real claude marked as a worker, with Arctri's settings", async () => {
  const { root, repo } = sandbox();
  store.saveConfig({ claudeConfigDir: "default" });
  const fake = join(root, "claude"), seen = join(root, "seen"), settings = join(root, "arctri.json");
  await Bun.write(fake, `#!/bin/sh\necho "worker=$STILI_WORKER config=\${CLAUDE_CONFIG_DIR:-none} $*" > ${seen}\n`);
  await Bun.write(settings, "{}");
  Bun.spawnSync(["chmod", "+x", fake]);
  const s = createServer({ port: 0, token: "secret", list: async () => [] });
  store.writeJson(join(store.home(), "server.json"), { pid: process.pid, port: s.port, token: "secret" });
  try {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "bin", "stili.ts"), "work", "--model", "sonnet"], {
      cwd: repo, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, STILI_CLAUDE: fake, CLAUDE_CONFIG_DIR: "/other", ARCTRI_CLAUDE_SETTINGS: settings, ARCTRI_MCP_CONFIG: "/m.json", ARCTRI_PLUGIN_DIR: root },
    });
    expect(await p.exited).toBe(0);
    expect((await Bun.file(seen).text()).trim()).toBe(`worker=1 config=none --permission-mode acceptEdits --settings ${settings} --mcp-config=/m.json --plugin-dir=${root} --model sonnet`);
  } finally {
    s.stop();
  }
});

test("a background subagent's request stays listed while claude never reports waiting", async () => {
  const { repo } = sandbox();
  const list = { status: "busy" };
  const terminals = new Terminals({ list: async () => [{ sessionId: "w1", cwd: repo, pid: 1, kind: "interactive", ...list }], changed: () => {}, exclude: () => new Set() });
  const ask = terminals.hook({ hook_event_name: "PermissionRequest", session_id: "w1", cwd: repo, worker: true, tool_name: "Bash", tool_input: { command: "curl x" }, agent_id: "a1" }, new AbortController().signal, false);
  const later = Date.now() + 60_000, now = Date.now;
  await Bun.sleep(20);
  try {
    Date.now = () => later;
    await terminals.refresh();
    expect(terminals.questions).toHaveLength(1);
    // เคยรอแล้วเลิกรอ คือตอบใน terminal ไปแล้ว
    list.status = "waiting";
    await terminals.refresh();
    list.status = "busy";
    await terminals.refresh();
    expect(terminals.questions).toHaveLength(0);
    expect(await ask).toBeNull();
  } finally {
    Date.now = now;
  }
});

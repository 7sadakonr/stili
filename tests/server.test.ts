import { expect, test, setDefaultTimeout } from "bun:test";
import { join } from "node:path";
import { childEnv, type AgentOptions } from "../src/agent";
import * as cli from "../src/cli";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { team } from "../src/teams";
import { sandbox, sh } from "./fixtures";

setDefaultTimeout(30_000);

function start(opts: Partial<Parameters<typeof createServer>[0]> = {}) {
  const s = createServer({ port: 0, token: "secret", list: async () => [], ...opts });
  const base = `http://127.0.0.1:${s.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: "POST", headers: { cookie: `stili_${s.port}=secret`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const state = async () => (await (await fetch(`${base}/api/state`, { headers: { authorization: "Bearer secret" } })).json()) as any;
  return { s, base, post, state };
}
const until = async (f: () => Promise<boolean> | boolean) => { for (let i = 0; i < 300 && !(await f()); i++) await Bun.sleep(20); };

test("API needs the token, same origin and JSON", async () => {
  const { repo } = sandbox();
  const { s, base, post, state } = start();
  try {
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    expect((await fetch(`${base}/api/state`, { headers: { authorization: "Bearer secret", host: "evil.example" } })).status).toBe(403);
    const login = await fetch(`${base}/?token=secret`, { redirect: "manual" });
    expect(login.headers.get("set-cookie")).toContain("HttpOnly");
    const add = { path: repo, title: "x", backlog: true };
    expect((await post("/api/tasks", add, { origin: "http://evil.example" })).status).toBe(403);
    expect((await post("/api/tasks", add, { "content-type": "text/plain" })).status).toBe(403);
    expect((await post("/api/tasks", add)).status).toBe(200);
    const projectId = (await state()).projects[0].id;
    expect((await post("/api/tasks", { projectId, teamId: "solo", title: "  " })).status).toBe(400);
    expect((await post("/api/tasks", { projectId, teamId: "nope", title: "x" })).status).toBe(404);
    expect((await fetch(`${base}/..%2fpackage.json`, { headers: { authorization: "Bearer secret" } })).status).toBe(404);
  } finally {
    s.stop();
  }
});

test("runs tasks side by side but only one at a time in a real folder", async () => {
  const { repo } = sandbox();
  const p = store.addProject(repo);
  const release: (() => void)[] = [];
  const agent = (_: AgentOptions) => ({ busy: false, ask: () => new Promise<string>((r) => release.push(() => r("เสร็จ"))), say() {}, interrupt() {}, kill() {} });
  const { s, post, state } = start({ deps: { agent } });
  try {
    for (const place of ["folder", "folder", "worktree"] as const) store.addTask(p, { title: place, place, source: "web", team: team("solo")! });
    s.tick();
    await until(() => release.length === 2);
    await Bun.sleep(1200);
    expect((await state()).tasks.map((t: any) => t.status)).toEqual(["running", "queued", "running"]);
    release.splice(0).forEach((f) => f());
    await until(() => release.length === 1);
    release.splice(0).forEach((f) => f());
    await until(async () => (await state()).tasks.every((t: any) => t.status === "done"));
    // งานที่จบแล้วส่งข้อความต่อได้
    const first = (await state()).tasks[0];
    expect((await post("/api/say", { taskId: first.id, member: "agent", text: "ต่อ" })).status).toBe(200);
    await until(() => release.length === 1);
    release.splice(0).forEach((f) => f());
    await until(async () => (await state()).tasks[0].status === "done");
    expect((await state()).running).toEqual({});
  } finally {
    s.stop();
  }
});

test("only a worker tab holds a permission request for `stili yes`", async () => {
  sandbox();
  const { s, base, post, state } = start();
  const ask = (worker = false) => post("/api/hook", { worker, hook_event_name: "PermissionRequest", session_id: "s1", cwd: "/tmp/x", tool_name: "Bash", tool_input: { command: "rm a" }, config_dir: "/cfg" });
  const watch = new AbortController();
  try {
    expect(await (await ask()).json()).toEqual({ output: null });
    await fetch(`${base}/api/stream`, { headers: { authorization: "Bearer secret" }, signal: watch.signal });
    const waiting = ask(true);
    await until(async () => (await state()).terminals.questions.length === 1);
    const q = (await state()).terminals.questions[0];
    expect((await post("/api/term/answer", { id: q.id, allow: true })).status).toBe(200);
    expect(((await (await waiting).json()) as any).output.hookSpecificOutput.decision).toEqual({ behavior: "allow" });
    expect(store.config().configDirs).toContain("/cfg");
  } finally {
    watch.abort();
    s.stop();
  }
});

test("a queued terminal message is delivered exactly once", async () => {
  const { repo } = sandbox();
  store.addProject(repo);
  const { s, post, state } = start();
  const fire = async (event: string, extra: object = {}) =>
    ((await (await post("/api/hook", { hook_event_name: event, session_id: "s1", cwd: repo, ...extra })).json()) as any).output;
  try {
    await fire("SessionStart");
    await fire("UserPromptSubmit", { prompt: "แก้บั๊ก" });
    await fire("PostToolBatch", { edited: true });
    const [card] = store.allTasks();
    expect(card).toMatchObject({ adopted: true, session: "s1" });
    expect((await post("/api/say", { taskId: card!.id, text: "หยุดก่อน" })).status).toBe(200);
    expect(await fire("PostToolBatch", { agent_id: "sub" })).toBeNull();
    expect((await fire("Stop")).hookSpecificOutput.additionalContext).toContain("หยุดก่อน");
    expect(await fire("Stop")).toBeNull();
    await fire("SessionEnd");
    expect((await state()).terminals.sessions).toEqual([]);
  } finally {
    s.stop();
  }
});

test("the hook command stays silent when no server is running", () => {
  sandbox();
  const run = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "bin", "stili.ts"), "hook"], {
    env: { ...process.env, STILI_AGENT: "", CLAUDE_CODE_ENTRYPOINT: "cli" },
    stdin: Buffer.from(JSON.stringify({ hook_event_name: "Stop", session_id: "s1" })),
  });
  expect(run().stdout.toString()).toBe("");
  store.writeJson(join(store.home(), "server.json"), { pid: 0, port: 1, token: "x" });
  const r = run();
  expect([r.exitCode, r.stdout.toString(), r.stderr.toString()]).toEqual([0, "", ""]);
});

test("opening claude in a repo starts the server, adds the project and shows the link", async () => {
  const { repo } = sandbox();
  const hook = (event: string, env: Record<string, string> = {}) => Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "bin", "stili.ts"), "hook"], {
    env: { ...process.env, STILI_AGENT: "", STILI_PORT: "0", CLAUDE_CODE_ENTRYPOINT: "cli", ...env },
    stdin: Buffer.from(JSON.stringify({ hook_event_name: event, session_id: "s1", cwd: repo, source: "startup" })),
  }).stdout.toString();
  try {
    expect(hook("SessionStart", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).toBe("");
    expect(store.projects()).toEqual([]);
    const out = JSON.parse(hook("SessionStart"));
    expect(out.systemMessage).toContain(`token=${store.token()}`);
    expect(store.projects().map((p) => p.name)).toEqual(["repo"]);
    store.saveConfig({ autoStart: false });
  } finally {
    const info = store.readJson<{ pid: number } | null>(join(store.home(), "server.json"), null);
    if (info) process.kill(info.pid, "SIGTERM");
  }
});

test("the queue follows priority and blockers, and merged work unblocks the next task", async () => {
  const { repo } = sandbox();
  store.saveConfig({ maxTasks: 1 });
  const p = store.addProject(repo);
  const started: string[] = [];
  const state: { merged: "open" | "merged" } = { merged: "open" };
  const server = createServer({
    port: 0, token: "t", list: async () => [],
    deps: {
      agent: () => {
        let die = () => {};
        return { busy: false, ask: () => new Promise<string>((_, reject) => (die = () => reject(new Error("ปิด")))), say() {}, interrupt() {}, kill: () => die() };
      },
      prepare: async (_p, t) => { started.push(t.title); return { dir: repo }; },
      merged: async () => state.merged,
    },
  });
  const api = async (path: string, body?: object) => {
    const r = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { authorization: "Bearer t", "content-type": "application/json" },
    });
    return { status: r.status, data: (await r.json()) as any };
  };
  const add = async (title: string, extra: object = {}) => (await api("/api/tasks", { projectId: p.id, title, backlog: true, ...extra })).data;
  try {
    const low = await add("ต่ำ", { priority: 4 });
    const urgent = await add("ด่วน", { priority: 1 });
    const after = await add("รอด่วน", { priority: 1, blockedBy: [urgent.id] });
    expect(low).toMatchObject({ auto: true, num: 1, status: "backlog" });
    expect((await api("/api/tasks/move", { taskId: low.id, to: "pr" })).status).toBe(400);

    store.updateTask(urgent.id, { status: "pr", prUrl: "https://example.com/1" });
    for (const t of [low, after]) store.updateTask(t.id, { status: "queued" });
    server.tick();
    await Bun.sleep(20);
    // งานที่รอยังเริ่มไม่ได้แม้สำคัญกว่า
    expect(started).toEqual(["ต่ำ"]);
    state.merged = "merged";
    await server.sweep();
    await api("/api/stop", { taskId: low.id });
    await Bun.sleep(20);
    server.tick();
    await Bun.sleep(20);
    expect(started).toEqual(["ต่ำ", "รอด่วน"]);
    const s = (await api("/api/state")).data;
    expect(s.tasks.find((t: any) => t.id === urgent.id)).toMatchObject({ status: "closed", key: "REP-2" });
    expect(s.projects[0].sessions).toBe(0);
  } finally {
    server.stop();
  }
});

test("tasks saved by the previous version still load with numbers", () => {
  const { repo } = sandbox();
  const p = store.addProject(repo);
  store.writeJson(join(store.stiliDir(p), "tasks.json"), [
    { id: "b", projectId: p.id, title: "สอง", team: { members: [] }, createdAt: 2, status: "done" },
    { id: "a", projectId: p.id, title: "หนึ่ง", team: { members: [] }, createdAt: 1, status: "stopped" },
  ]);
  expect(store.tasks(p).map((t) => [t.id, t.num])).toEqual([["b", 2], ["a", 1]]);
});

test("claude sessions that are already open show up as projects, worktrees included", async () => {
  const { repo, root } = sandbox();
  sh(repo, "git", "worktree", "add", "-q", join(root, "side"), "-b", "side");
  const server = createServer({
    port: 0, token: "t",
    list: async () => [repo, join(root, "side"), root].map((cwd, i) => ({ sessionId: `s${i}`, cwd, pid: i + 1, kind: "interactive", status: i ? "busy" : "idle" })),
  });
  try {
    const stream = new AbortController();
    const headers = { authorization: "Bearer t" };
    await fetch(`http://127.0.0.1:${server.port}/api/stream`, { headers, signal: stream.signal });
    await Bun.sleep(300);
    const s = (await (await fetch(`http://127.0.0.1:${server.port}/api/state`, { headers })).json()) as any;
    stream.abort();
    // โฟลเดอร์ที่ไม่ใช่ git ไม่ถูกเพิ่ม และ worktree นับเป็น repo เดิม
    expect(s.projects.map((p: any) => [p.name, p.sessions, p.busy])).toEqual([["repo", 2, true]]);
  } finally {
    server.stop();
  }
});

test("a task sent to a CLI session wakes it, and its Stop sends the card to review", async () => {
  const { repo } = sandbox();
  const p = store.addProject(repo);
  let open = true;
  const server = createServer({
    port: 0, token: "t", wakeHoldMs: 5000,
    list: async () => (open ? [{ sessionId: "cli1", cwd: repo, pid: 1, kind: "interactive", status: "idle" }] : []),
  });
  const api = async (path: string, body?: object) => {
    const r = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { authorization: "Bearer t", "content-type": "application/json" },
    });
    return { status: r.status, data: (await r.json()) as any };
  };
  const hook = (hook_event_name: string, extra: object = {}) => api("/api/hook", { hook_event_name, session_id: "cli1", cwd: repo, ...extra });
  const wake = () => api("/api/wake", { session_id: "cli1", cwd: repo }).then((r) => r.data);
  const task = () => store.allTasks().at(-1)!;
  try {
    const stream = new AbortController();
    await fetch(`http://127.0.0.1:${server.port}/api/stream`, { headers: { authorization: "Bearer t" }, signal: stream.signal });
    const first = wake();
    await Bun.sleep(300);
    stream.abort();
    await api("/api/tasks", { projectId: p.id, sessionId: "cli1", title: "แก้หัวเว็บ" });
    expect((await first).message).toContain("แก้หัวเว็บ");
    expect(task()).toMatchObject({ status: "running", session: "cli1", place: "worktree" });
    expect(task().ws!.branch).toStartWith("stili/");
    await hook("Stop", { last_assistant_message: 'แก้แล้ว\n```json\n{"action":"done","title":"แก้หัวเว็บ","summary":"แก้แล้ว ตรวจด้วย bun test"}\n```' });
    await until(() => task().status === "done");
    expect(task()).toMatchObject({ status: "done", summary: { result: "แก้แล้ว ตรวจด้วย bun test" } });

    // คุยต่อจากการ์ด ปลุก session อีกครั้ง
    const second = wake();
    await Bun.sleep(100);
    await api("/api/say", { taskId: task().id, text: "เปลี่ยนสีด้วย" });
    expect((await second).message).toContain("เปลี่ยนสีด้วย");
    expect(task().status).toBe("running");
    await hook("UserPromptSubmit", { prompt: "ช่วยดู login" });
    const s = (await api("/api/state")).data.terminals.sessions[0];
    expect(s).toMatchObject({ prompt: "ช่วยดู login", working: true, projectId: p.id });

    // ตัวรอเก่าถูกแทนต้องเลิกไป
    const old = wake();
    await Bun.sleep(100);
    const newer = wake();
    expect(await old).toEqual({ message: null, done: true });
    await hook("SessionEnd");
    expect((await newer).done).toBe(true);
    expect(task()).toMatchObject({ status: "stopped" });

  } finally {
    server.stop();
  }
});

const done = (extra = "") => `เสร็จ\n\`\`\`json\n{"action":"done","title":"ปรับตะกร้า","summary":"ทำแล้ว"${extra}}\n\`\`\``;

async function terminal(opts: Partial<Parameters<typeof createServer>[0]> = {}) {
  const { repo } = sandbox();
  const p = store.addProject(repo);
  let open = true;
  const agent = (_: AgentOptions) => ({ busy: false, ask: () => new Promise<string>(() => {}), say() {}, interrupt() {}, kill() {} });
  const app = start({ wakeHoldMs: 20_000, list: async () => (open ? [{ sessionId: "cli1", cwd: repo, pid: 1, kind: "interactive", status: "idle" }] : []), ...opts, deps: { agent, ...opts.deps } });
  const hook = (hook_event_name: string, extra: object = {}) => app.post("/api/hook", { hook_event_name, session_id: "cli1", cwd: repo, ...extra });
  const wake = async () => (await (await app.post("/api/wake", { session_id: "cli1", cwd: repo })).json()) as any;
  // หน้าเว็บที่เปิดอยู่ทำให้ server อ่านรายชื่อ session
  const link = async () => {
    const watch = new AbortController();
    await fetch(`${app.base}/api/stream`, { headers: { authorization: "Bearer secret" }, signal: watch.signal });
    const woken = wake();
    await until(async () => (await app.state()).terminals.sessions[0]?.linked);
    watch.abort();
    return { woken };
  };
  const add = (body: object = {}) => app.post("/api/tasks", { projectId: p.id, title: "ตะกร้า", ...body });
  const task = () => store.allTasks().at(-1)!;
  return { ...app, repo, p, hook, wake, link, add, task, close: () => { open = false; } };
}

test("a new task goes to an idle CLI, waits for its subagents, checks, then opens a PR", async () => {
  const bodies: string[] = [];
  const t = await terminal({ deps: { openPr: async (_ws, _t, title, body) => { bodies.push(`${title}\n${body}`); return "https://pr/1"; } } });
  try {
    const { woken } = await t.link();
    await t.add();
    const message = (await woken).message as string;
    expect(message).toContain("Orchestrator");
    expect(message).toContain('ตั้ง parameter model ของ Agent tool เป็น "sonnet"');
    expect(message).toContain(t.task().ws!.dir);
    expect(t.task()).toMatchObject({ status: "running", session: "cli1", routed: true });
    expect(t.task().team.name).toBe("AI จัดทีม");

    await t.hook("PreToolUse", { tool_name: "Agent", tool_input: { description: "ลูกทีม 1: API" } });
    await t.hook("SubagentStart", { agent_id: "a1", agent_type: "general-purpose" });
    await t.hook("PostToolBatch", { agent_id: "a1", tool: "Edit cart.ts" });
    expect((await t.state()).terminals.sessions[0].agents).toMatchObject([{ title: "ลูกทีม 1: API", activity: "Edit cart.ts", status: "doing" }]);
    // จบรอบทั้งที่ subagent ยังทำอยู่ ยังไม่ถือว่าเสร็จ
    await t.hook("Stop", { last_assistant_message: "รอลูกทีม", background_tasks: [{ type: "subagent", status: "running" }] });
    expect(t.task().status).toBe("running");
    await t.hook("SubagentStop", { agent_id: "a1", agent_type: "general-purpose", last_assistant_message: "ทำ API แล้ว" });
    await t.hook("SubagentStop", { agent_id: "internal", agent_type: "" });
    expect(t.task().steps).toMatchObject([{ title: "ลูกทีม 1: API", status: "done", report: "ทำ API แล้ว" }]);

    // คำสั่งตรวจไม่ผ่าน ส่งกลับ terminal เดิม
    const again = t.wake();
    await t.hook("Stop", { last_assistant_message: done(',"checks":["test -f fixed.txt"]'), background_tasks: [] });
    expect((await again).message).toContain("test -f fixed.txt");
    expect(t.task()).toMatchObject({ status: "running", round: 1 });

    const dir = t.task().ws!.dir;
    sh(dir, "sh", "-c", "echo ok > fixed.txt && git add -A && git commit -qm 'fix' -m 'Co-Authored-By: Claude <noreply@anthropic.com>'");
    await t.hook("Stop", { last_assistant_message: done(',"checks":["test -f fixed.txt"],"found":[{"title":"บั๊กอื่น","body":"x"}]'), background_tasks: [] });
    await until(() => store.findTask(t.task().id) !== undefined && store.allTasks().some((x) => x.status === "pr"));
    const card = store.allTasks().find((x) => x.status === "pr")!;
    expect(card.prUrl).toBe("https://pr/1");
    expect(bodies[0]).toContain("test -f fixed.txt");
    expect(store.allTasks().map((x) => x.title)).toContain("บั๊กอื่น");
  } finally {
    t.s.stop();
  }
});

test("closing the CLI mid-task stops the card", async () => {
  const t = await terminal();
  try {
    await t.link();
    await t.add({ title: "อีกงาน" });
    await until(() => t.task().status === "running");
    expect(t.task().session).toBe("cli1");
    t.close();
    await t.hook("SessionEnd");
    expect(t.task().status).toBe("stopped");
    expect(t.task().session).toBeUndefined();
  } finally {
    t.s.stop();
  }
});

test("work typed in the terminal becomes a card that stays; chat does not", async () => {
  const t = await terminal();
  const type = (prompt: string) => t.hook("UserPromptSubmit", { prompt });
  const end = (text: string) => t.hook("Stop", { last_assistant_message: text, background_tasks: [] });
  const cards = () => store.allTasks();
  try {
    await t.link();
    await type("สวัสดี");
    await t.hook("PostToolBatch", { tool: "Read a.ts", edited: false });
    await end("สวัสดี");
    expect(cards()).toHaveLength(0);

    await type("แก้หน้าตะกร้า\nให้ responsive");
    await t.hook("PostToolBatch", { tool: "Edit cart.ts", edited: true });
    expect(cards()).toMatchObject([{ title: "แก้หน้าตะกร้า", status: "running", adopted: true, session: "cli1", place: "folder" }]);
    await end("แก้แล้ว");
    expect(cards()[0]).toMatchObject({ status: "done", summary: { result: "แก้แล้ว" } });

    // คำสั่งต่อต่อท้ายใบเดิม
    await type("เปลี่ยนสีด้วย");
    expect(cards()).toMatchObject([{ status: "running", body: "แก้หน้าตะกร้า\nให้ responsive\n\nเปลี่ยนสีด้วย" }]);
    await end("เปลี่ยนแล้ว");

    // ปิดการ์ดแล้ว งานถัดไปเป็นใบใหม่ และ subagent ติดมากับการ์ด
    await t.post("/api/tasks/move", { taskId: cards()[0]!.id, to: "closed" });
    await type("เพิ่มปุ่ม export");
    await t.hook("PreToolUse", { tool_name: "Agent", tool_input: { description: "ลูกทีม 1" } });
    await t.hook("SubagentStart", { agent_id: "a1", agent_type: "general-purpose" });
    expect(cards()).toHaveLength(2);
    expect(cards()[1]).toMatchObject({ title: "เพิ่มปุ่ม export", steps: [{ title: "ลูกทีม 1", status: "doing" }] });

    // ปิด terminal กลางงาน การ์ดยังอยู่
    t.close();
    await t.hook("SessionEnd");
    expect(cards()[1]).toMatchObject({ status: "done", reason: "terminal ถูกปิดก่อนจบรอบ" });
  } finally {
    t.s.stop();
  }
});

test("stop really stops the CLI and its subagents, and a card can be handed to a terminal", async () => {
  const t = await terminal();
  const out = async (event: string, extra: object = {}) => ((await (await t.hook(event, extra)).json()) as any).output;
  try {
    const { woken } = await t.link();
    await t.hook("UserPromptSubmit", { prompt: "งานยาว" });
    await t.hook("PostToolBatch", { edited: true });
    const card = () => store.allTasks()[0]!;
    await t.post("/api/stop", { taskId: card().id });
    expect(card().status).toBe("stopped");
    expect(await out("PostToolBatch", { agent_id: "a1" })).toMatchObject({ continue: false });
    expect(await out("PostToolBatch")).toMatchObject({ continue: false });
    expect(await out("UserPromptSubmit", { prompt: "<task-notification>x" })).toMatchObject({ continue: false });
    // คำสั่งใหม่จากผู้ใช้ยกเลิกการหยุด
    await t.hook("UserPromptSubmit", { prompt: "ทำต่อ" });
    expect(await out("PostToolBatch", { edited: true })).toBeNull();
    await t.hook("Stop", { last_assistant_message: "จบ", background_tasks: [] });

    // การ์ดใน Backlog กด "ให้ทำเลย" แล้ว claude ที่เปิดอยู่ได้คำสั่งงาน
    store.setAutoPick(t.p.id, false);
    await t.add({ title: "งานจาก backlog", backlog: true });
    const res = await t.post("/api/tasks/move", { taskId: t.task().id, to: "queued" });
    expect(res.status).toBe(200);
    expect((await woken).message).toContain("งานจาก backlog");
    expect(t.task()).toMatchObject({ status: "running", session: "cli1" });
  } finally {
    t.s.stop();
  }
});

test("a board job in the CLI runs as Orchestrator, workers, sub-teams and reviewer, with the Permission agent", async () => {
  const judged: string[] = [];
  const t = await terminal({ deps: { judge: async (q) => (judged.push(q), JSON.parse(q).input.command.startsWith("curl") ? '{"decision":"ask","reason":"ออกเครือข่าย"}' : '{"decision":"allow","reason":"ใช้ในงาน"}') } });
  const hook = async (event: string, extra: object = {}) => ((await (await t.hook(event, { orchestrates: true, ...extra })).json()) as any).output;
  let seq = 0;
  const spawn = async (type: string, description: string, parent?: string) => {
    const out = await hook("PreToolUse", { tool_name: "Agent", agent_id: parent, tool_input: { subagent_type: type, description, model: "sonnet" } });
    if (out) return { id: "", denied: out.hookSpecificOutput.permissionDecisionReason as string };
    const id = `a${++seq}`;
    await hook("SubagentStart", { agent_id: id, agent_type: type });
    return { id, denied: "" };
  };
  const stop = (id: string, report = "เสร็จ") => hook("SubagentStop", { agent_id: id, last_assistant_message: report });
  const pass = (ok: boolean) => `\`\`\`json\n{"pass": ${ok}, "reason": "${ok ? "ผ่าน" : "เทสต์ล้ม"}"}\n\`\`\``;
  const steps = () => t.task().steps!.map((s) => [s.id, s.status, s.note]);
  try {
    await hook("SessionStart");
    const { woken } = await t.link();
    await t.add();
    const brief = (await woken).message;
    expect(brief).toContain("stili:worker");
    expect(t.task()).toMatchObject({ status: "running", orchestrated: true });
    const dir = t.task().ws!.dir;
    const write = (path: string, content?: string, agent_id?: string) => hook("PreToolUse", { tool_name: "Write", agent_id, tool_input: { file_path: path, content } });
    const why = (out: any) => out.hookSpecificOutput.permissionDecisionReason;

    // ก่อนมีแผน: สร้าง worker หรือแก้ไฟล์เองไม่ได้
    expect((await spawn("stili:worker", "w1 API")).denied).toContain("plan.json");
    expect(why(await write(`${dir}/sum.js`, "x"))).toContain("Orchestrator ไม่แก้ไฟล์");
    expect(why(await write(`${dir}/.stili/plan.json`, "{}"))).toContain("ไม่ตรงรูปแบบ");
    const step = (id: string, after: string[] = []) => ({ id, title: `งาน ${id}`, instructions: "ทำ", accept: "ผ่าน", role: "coder", model: "opus", after });
    expect((await write(`${dir}/.stili/plan.json`, JSON.stringify({ action: "assign", checks: [], tasks: [step("w1"), step("w2"), step("w3", ["w1"])] }))).hookSpecificOutput.permissionDecision).toBe("allow");
    expect(steps()).toEqual([["w1", "todo", undefined], ["w2", "todo", undefined], ["w3", "todo", undefined]]);
    // แผนใหม่แทนคำสั่งตรวจเดิมได้
    const plan = (checks: string[]) => write(`${dir}/.stili/plan.json`, JSON.stringify({ action: "assign", checks, tasks: [step("w1"), step("w2"), step("w3", ["w1"])] }));
    await plan(["bun test nope"]);
    expect(t.task().checks).toEqual(["bun test nope"]);
    await plan([]);
    expect(t.task().checks).toEqual([]);

    expect((await spawn("general-purpose", "w1 API")).denied).toContain("stili:worker");
    expect((await spawn("stili:worker", "w3 เทสต์")).denied).toContain("w1");
    expect((await hook("PreToolUse", { tool_name: "Agent", tool_input: { subagent_type: "stili:worker", description: "w1", name: "mate" } })).hookSpecificOutput.permissionDecision).toBe("deny");
    const w1 = await spawn("stili:worker", "w1 API");
    expect((await spawn("stili:worker", "w1 ซ้ำ")).denied).toContain("มี worker");

    // worker แตกทีมย่อยได้ ลูกทีมแตกต่อไม่ได้ และ worker ที่รอลูกทีมยังไม่ถือว่าจบ
    const coder = await spawn("stili:coder", "เขียน API", w1.id);
    expect((await spawn("stili:coder", "ลึกไป", coder.id)).denied).toContain("เฉพาะ worker");
    await stop(w1.id, "รอลูกทีม");
    expect(steps()[0]).toEqual(["w1", "doing", "รอทีมย่อย"]);
    expect(t.task().steps![0]!.team).toMatchObject([{ role: "coder", title: "เขียน API", status: "doing" }]);

    // สิทธิ์: กฎปฏิเสธเอง, AI อนุมัติ, ไม่แน่ใจถามคุณ
    expect(why(await hook("PreToolUse", { tool_name: "Bash", agent_id: coder.id, tool_input: { command: "git push" } }))).toContain("git push");
    const ask = (command: string) => hook("PermissionRequest", { worker: true, agent_id: coder.id, tool_name: "Bash", tool_input: { command } });
    expect((await ask("bun add zod")).hookSpecificOutput.decision.behavior).toBe("allow");
    const watch = new AbortController();
    await fetch(`${t.base}/api/stream`, { headers: { authorization: "Bearer secret" }, signal: watch.signal });
    const waiting = ask("curl http://example.com");
    await until(async () => (await t.state()).terminals.questions.length === 1);
    const q = (await t.state()).terminals.questions[0];
    expect(q.note).toBe("ออกเครือข่าย");
    await t.post("/api/term/answer", { id: q.id, allow: false });
    expect((await waiting).hookSpecificOutput.decision.behavior).toBe("deny");
    watch.abort();
    expect(t.task().permissions!.filter((p) => p.agent === "w1/coder").map((p) => [p.agent, p.behavior, p.by])).toEqual([["w1/coder", "deny", "rule"], ["w1/coder", "deny", "rule"], ["w1/coder", "allow", "ai"], ["w1/coder", "deny", "you"]]);

    await stop(coder.id);
    await hook("SubagentStart", { agent_id: w1.id, agent_type: "stili:worker" });
    await stop(w1.id);
    expect(steps()[0]).toEqual(["w1", "doing", "รอตรวจ"]);
    const bad = await spawn("stili:reviewer", "ตรวจ w1");
    await stop(bad.id, pass(false));
    expect(steps()[0]).toEqual(["w1", "failed", "เทสต์ล้ม"]);
    const again = await spawn("stili:worker", "w1 แก้");
    await stop(again.id);
    // ผลตรวจรอบก่อนใช้กับงานรอบใหม่ไม่ได้
    expect(steps()[0]).toEqual(["w1", "doing", "รอตรวจ"]);
    const good = await spawn("stili:reviewer", "ตรวจ w1");
    await stop(good.id, pass(true));
    expect(steps()[0]).toEqual(["w1", "done", undefined]);

    // ปิดงานตอนยังตรวจไม่ครบถูกส่งกลับ
    const next = t.wake();
    await until(async () => (await t.state()).terminals.sessions[0]?.linked);
    await hook("Stop", { last_assistant_message: done(), background_tasks: [] });
    expect((await next).message).toContain("w2 งาน w2, w3 งาน w3");
    expect(t.task().status).toBe("running");
  } finally {
    t.s.stop();
  }
});

test("typed work is not judged by the Permission agent, and a subagent report is not a typed command", async () => {
  const judged: string[] = [];
  const t = await terminal({ deps: { judge: async (q) => (judged.push(q), '{"decision":"allow"}') } });
  const hook = async (event: string, extra: object = {}) => ((await (await t.hook(event, { orchestrates: true, ...extra })).json()) as any).output;
  try {
    await hook("SessionStart");
    await hook("UserPromptSubmit", { prompt: "เพิ่มฟังก์ชัน" });
    await hook("PostToolBatch", { edited: true });
    expect(t.task().adopted).toBe(true);
    expect(await hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "bun add zod" } })).toBeNull();
    expect(await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "git push" } })).toBeNull();
    expect(judged).toEqual([]);
    const before = t.task().body;
    await hook("UserPromptSubmit", { prompt: '<agent-message from="a1">\n[Subagent hand-back] เสร็จแล้ว' });
    expect(t.task().body).toBe(before);
  } finally {
    t.s.stop();
  }
});

test("locked to the normal account: other accounts are invisible and agents ignore their config dir", async () => {
  sandbox();
  store.saveConfig({ claudeConfigDir: "default", configDirs: ["", "/other"] });
  const listed: string[] = [];
  const { s, base, post, state } = start({ list: async (dir: string) => (listed.push(dir), []) });
  const hook = async (config_dir: string, session_id: string) =>
    ((await (await post("/api/hook", { hook_event_name: "SessionStart", session_id, cwd: "/tmp/x", config_dir })).json()) as any).output;
  const watch = new AbortController();
  const before = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = "/other";
    expect(childEnv().CLAUDE_CONFIG_DIR).toBeUndefined();
    await hook("/other", "second");
    expect(await (await post("/api/wake", { session_id: "second", cwd: "/tmp/x", config_dir: "/other" })).json()).toEqual({ message: null, done: true });
    await fetch(`${base}/api/stream`, { headers: { authorization: "Bearer secret" }, signal: watch.signal });
    await until(() => listed.length > 0);
    expect(new Set(listed)).toEqual(new Set([""]));
    expect((await state()).terminals.sessions).toEqual([]);
    expect([store.ownAccount("~/.claude"), store.ownAccount("/other")]).toEqual([true, false]);
    // ไม่ล็อกยังเหมือนเดิม
    store.saveConfig({ claudeConfigDir: undefined });
    expect(childEnv().CLAUDE_CONFIG_DIR).toBe("/other");
    expect(store.ownAccount("/other")).toBe(true);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    watch.abort();
    s.stop();
  }
});

test("/stili:goal keeps the same chat working until the checks pass, then opens a PR", async () => {
  const opened: string[] = [];
  const t = await terminal({ deps: { openPr: async (_ws: unknown, _t: unknown, _title: string, body: string) => (opened.push(body), "https://pr/goal") } as any });
  const card = () => store.allTasks()[0]!;
  const done = (checks: string) => `\`\`\`json\n{"action":"done","title":"ทำตามเป้า","summary":"เสร็จ","checks":["${checks}"]}\n\`\`\``;
  try {
    await t.hook("SessionStart");
    const { woken } = await t.link();
    await t.hook("UserPromptSubmit", { prompt: "/stili:goal ให้มีไฟล์ fixed.txt\nและเทสต์ผ่าน" });
    expect(card()).toMatchObject({ goal: true, title: "ให้มีไฟล์ fixed.txt", session: "cli1", auto: true, openedBy: { kind: "terminal" } });
    expect(card().adopted).toBeUndefined();
    // รอบของ skill จบ แล้ว stili ส่งงานพร้อม worktree กลับเข้าแชตเดิม
    await t.hook("Stop", { last_assistant_message: "เข้าคิวแล้ว", background_tasks: [] });
    const brief = (await woken).message;
    expect(brief).toContain("เป้าหมาย: ให้มีไฟล์ fixed.txt");
    expect(brief).toContain(card().ws!.dir);
    expect(card()).toMatchObject({ status: "running", session: "cli1" });
    expect(card().startedAt).toBeGreaterThan(0);
    expect(store.allTasks()).toHaveLength(1);

    // ยังไม่ถึงเป้า: คำสั่งตรวจไม่ผ่าน สั่งให้ทำต่อ
    const again = t.wake();
    await t.hook("Stop", { last_assistant_message: done("test -f fixed.txt"), background_tasks: [] });
    expect((await again).message).toContain("test -f fixed.txt");
    expect(card()).toMatchObject({ status: "running", round: 1 });
    expect(opened).toEqual([]);

    sh(card().ws!.dir, "sh", "-c", "echo ok > fixed.txt && git add -A && git commit -qm fix");
    await t.hook("Stop", { last_assistant_message: done("test -f fixed.txt"), background_tasks: [] });
    await until(() => card().status === "pr");
    expect(card().prUrl).toBe("https://pr/goal");
  } finally {
    t.s.stop();
  }
});

const review = (pass: boolean, reason: string) => `\`\`\`json\n{"pass": ${pass}, "reason": "${reason}"}\n\`\`\``;

/** claude ใน terminal ที่รับการ์ดแบบ Orchestrator และงานย่อย w1 ผ่านตรวจแล้ว */
async function looped(opts: Partial<Parameters<typeof createServer>[0]> = {}, unattended = true) {
  const t = await terminal(opts);
  store.saveConfig({ unattended });
  const hook = async (event: string, extra: object = {}) => ((await (await t.hook(event, { orchestrates: true, ...extra })).json()) as any).output;
  let seq = 0;
  const run = async (type: string, description: string, report = "เสร็จ") => {
    const out = await hook("PreToolUse", { tool_name: "Agent", tool_input: { subagent_type: type, description } });
    if (out) return out.hookSpecificOutput.permissionDecisionReason as string;
    const id = `g${++seq}`;
    await hook("SubagentStart", { agent_id: id, agent_type: type });
    await hook("SubagentStop", { agent_id: id, last_assistant_message: report });
    return "";
  };
  const plan = (...ids: string[]) => hook("PreToolUse", { tool_name: "Write", tool_input: {
    file_path: `${t.task().ws!.dir}/.stili/plan.json`,
    content: JSON.stringify({ action: "assign", checks: [], tasks: ids.map((id) => ({ id, title: `งาน ${id}`, instructions: "ทำ", accept: "ผ่าน", role: "coder", model: "sonnet", after: [] })) }),
  } });
  const work = async (id: string) => {
    await run("stili:worker", `${id} งาน`);
    sh(t.task().ws!.dir, "sh", "-c", `echo ${id} > ${id}.txt`);
    await run("stili:reviewer", `ตรวจ ${id}`, review(true, "ผ่าน"));
  };
  /** จบรอบด้วย done แล้วคืนข้อความที่ stili ส่งกลับ */
  const finish = async (extra = "") => {
    const next = t.wake();
    await until(async () => (await t.state()).terminals.sessions[0]?.linked);
    await hook("Stop", { last_assistant_message: done(extra), background_tasks: [] });
    return (await next).message as string;
  };
  await hook("SessionStart");
  const { woken } = await t.link();
  await t.add({ body: "ต้องมีสองไฟล์" });
  const brief = (await woken).message as string;
  await plan("w1");
  await work("w1");
  return { ...t, hook, run, plan, work, finish, brief };
}

test("a terminal Orchestrator loops until an independent goal review passes, then opens a PR", async () => {
  const bodies: string[] = [];
  const t = await looped({ deps: { openPr: async (_ws, _t, _title, body) => { bodies.push(body); return "https://pr/loop"; } } });
  try {
    expect(t.brief).toContain('description "ตรวจ goal"');
    expect(t.brief).toContain("ตรวจว่างานในโฟลเดอร์นี้ถึงเป้าหมายของการ์ดหรือยัง");
    expect(t.brief).toContain(join(t.repo, ".stili", "memory.md"));

    const asked = await t.finish();
    expect(asked).toContain("ตรวจ goal");
    expect(asked).toContain("ต้องมีสองไฟล์");
    expect(t.task()).toMatchObject({ status: "running", round: 1 });

    expect(await t.run("stili:reviewer", "ตรวจ goal", review(false, "ยังขาดไฟล์ที่สอง"))).toBe("");
    const again = await t.finish();
    expect(again).toContain("ยังขาดไฟล์ที่สอง");
    expect(again).toContain("1/5");
    expect(again).toContain(".stili/plan.json");
    expect(t.task()).toMatchObject({ status: "running", round: 0, loops: [{ pass: false, steps: 1 }] });

    // ผลตรวจที่บันทึกแล้วใช้ซ้ำไม่ได้
    expect(await t.finish()).toContain('description "ตรวจ goal"');
    expect(t.task().loops).toHaveLength(1);

    // ผลตรวจก่อน worker รอบล่าสุดใช้ไม่ได้
    await t.plan("w1", "w2");
    expect(await t.run("stili:reviewer", "ตรวจ goal", review(true, "ครบ"))).toContain("ต้องรอ w2");
    await t.work("w2");
    await t.run("stili:reviewer", "ตรวจ goal", review(true, "ครบ"));
    await t.work("w2");
    expect(await t.finish()).toContain('description "ตรวจ goal"');
    expect(bodies).toEqual([]);

    await t.run("stili:reviewer", "ตรวจ goal", review(true, "ครบ"));
    await t.hook("Stop", { last_assistant_message: done(), background_tasks: [] });
    await until(() => t.task().status === "pr");
    expect(t.task()).toMatchObject({ status: "pr", prUrl: "https://pr/loop", loops: [{ pass: false }, { pass: true }] });
    expect(bodies[0]).toContain("### รอบที่ทำจนถึงเป้าหมาย");
    expect(bodies[0]).toContain("ยังขาดไฟล์ที่สอง");
  } finally {
    t.s.stop();
  }
});

test("a terminal loop that runs out of rounds waits for a person, and dragging the card back starts over", async () => {
  const t = await looped();
  try {
    store.saveConfig({ maxLoops: 1 });
    await t.run("stili:reviewer", "ตรวจ goal", review(false, "ขาด ก"));
    await t.hook("Stop", { last_assistant_message: done(), background_tasks: [] });
    await until(() => t.task().status === "escalated");
    expect(t.task()).toMatchObject({ status: "escalated", awaiting: "cli", loops: [{ pass: false }] });
    expect(t.task().reason).toContain("ขาด ก");

    const move = (to: string) => t.post("/api/tasks/move", { taskId: t.task().id, to });
    await move("backlog");
    expect(t.task().loops).toHaveLength(1);
    await move("queued");
    expect(t.task().loops).toBeUndefined();
  } finally {
    t.s.stop();
  }
});

test("a goal review that started before a worker finished is not used", async () => {
  const t = await looped();
  try {
    const spawn = (type: string, description: string) => t.hook("PreToolUse", { tool_name: "Agent", tool_input: { subagent_type: type, description } });
    expect(await spawn("stili:worker", "w1 แก้เพิ่ม")).toBeFalsy();
    expect(await spawn("stili:reviewer", "ตรวจ goal")).toBeFalsy();
    await t.hook("SubagentStart", { agent_id: "late", agent_type: "stili:worker" });
    await t.hook("SubagentStart", { agent_id: "early", agent_type: "stili:reviewer" });
    await t.hook("SubagentStop", { agent_id: "early", last_assistant_message: review(true, "ครบ") });
    await t.hook("SubagentStop", { agent_id: "late", last_assistant_message: "เสร็จ" });
    await t.run("stili:reviewer", "ตรวจ w1", review(true, "ผ่าน"));
    expect(await t.finish()).toContain('description "ตรวจ goal"');
    expect(t.task().loops).toBeUndefined();
  } finally {
    t.s.stop();
  }
});

test("files left behind by check commands do not count as progress", async () => {
  const t = await looped();
  const checks = ',"checks":["echo x >> out.log"]';
  try {
    await t.run("stili:reviewer", "ตรวจ goal", review(false, "ขาด ก"));
    expect(await t.finish(checks)).toContain("ขาด ก");
    await t.run("stili:reviewer", "ตรวจ goal", review(false, "ขาด ก"));
    await t.hook("Stop", { last_assistant_message: done(checks), background_tasks: [] });
    await until(() => t.task().status === "escalated");
    expect(t.task().reason).toContain("ไม่มีอะไรเปลี่ยน");
  } finally {
    t.s.stop();
  }
});

test("failed checks do not use up the chance to ask for a goal review, which is still bounded", async () => {
  const t = await looped();
  const checks = ',"checks":["test -f ok.txt"]';
  try {
    await t.finish(checks);
    await t.finish(checks);
    expect(t.task()).toMatchObject({ status: "running", round: 2 });
    sh(t.task().ws!.dir, "sh", "-c", "echo ok > ok.txt");
    expect(await t.finish(checks)).toContain('description "ตรวจ goal"');
    expect(t.task()).toMatchObject({ status: "running", round: 1 });
    await t.finish(checks);
    await t.hook("Stop", { last_assistant_message: done(checks), background_tasks: [] });
    await until(() => t.task().status === "escalated");
    expect(t.task().reason).toContain("ยังไม่มีผลตรวจ goal");
  } finally {
    t.s.stop();
  }
});

test("the goal reviewer is refused when the card does not loop", async () => {
  const t = await looped({}, false);
  try {
    expect(t.brief).not.toContain("ตรวจ goal");
    expect(await t.run("stili:reviewer", "ตรวจ goal")).toContain("description ต้องขึ้นต้น");
  } finally {
    t.s.stop();
  }
});

test("a new terminal taking over an unplanned round is told what is still missing", () => {
  const { repo } = sandbox();
  store.saveConfig({ unattended: true });
  const p = store.addProject(repo);
  const task = store.addTask(p, { title: "ก", source: "web", team: team("solo")!, auto: true });
  const t = { ...task, orchestrated: true, loops: [{ pass: false, reason: "ขาดไฟล์ที่สอง", steps: 1 }] };
  expect(cli.resume(p, t, "")).toContain("ยังขาด: ขาดไฟล์ที่สอง");
  const step = { id: "w", title: "w", accept: "", instructions: "", after: [], status: "done" as const, attempts: 0, isolated: false };
  expect(cli.resume(p, { ...t, steps: [step, step] }, "")).not.toContain("ยังขาด: ");
});

test("a goal card whose terminal is gone stays a goal when the background team takes it", async () => {
  const { repo } = sandbox();
  const p = store.addProject(repo);
  const task = store.addTask(p, { title: "ก", source: "cli", team: team("solo")!, auto: true, session: "gone", goal: true });
  const agent = (_: AgentOptions) => ({ busy: false, ask: () => new Promise<string>(() => {}), say() {}, interrupt() {}, kill() {} });
  const { s } = start({ deps: { agent } });
  try {
    await until(() => !store.findTask(task.id)!.session);
    expect(store.findTask(task.id)).toMatchObject({ goal: true });
  } finally {
    s.stop();
  }
});

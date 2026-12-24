import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentOptions } from "../src/agent";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { sandbox, sh } from "./fixtures";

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
    expect((await post("/api/projects", { path: repo }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await post("/api/projects", { path: repo }, { "content-type": "text/plain" })).status).toBe(403);
    expect((await post("/api/projects", { path: repo })).status).toBe(200);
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
    for (const place of ["folder", "folder", "worktree"]) await post("/api/tasks", { projectId: p.id, teamId: "solo", title: place, place });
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

test("a terminal permission request is answered from the web, once a page is watching", async () => {
  sandbox();
  const { s, base, post, state } = start();
  const ask = () => post("/api/hook", { hook_event_name: "PermissionRequest", session_id: "s1", cwd: "/tmp/x", tool_name: "Bash", tool_input: { command: "rm a" }, config_dir: "/cfg" });
  const watch = new AbortController();
  try {
    expect(await (await ask()).json()).toEqual({ output: null });
    await fetch(`${base}/api/stream`, { headers: { authorization: "Bearer secret" }, signal: watch.signal });
    const waiting = ask();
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
  sandbox();
  const { s, post, state } = start();
  const fire = async (event: string, extra: object = {}) =>
    ((await (await post("/api/hook", { hook_event_name: event, session_id: "s1", cwd: "/tmp/x", ...extra })).json()) as any).output;
  try {
    expect((await post("/api/term/message", { sessionId: "s1", text: "หยุดก่อน" })).status).toBe(400);
    await fire("SessionStart");
    expect((await post("/api/term/message", { sessionId: "s1", text: "หยุดก่อน" })).status).toBe(200);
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
    expect((await api("/api/tasks/update", { taskId: urgent.id, blockedBy: [after.id] })).status).toBe(400);
    expect((await api("/api/tasks/move", { taskId: low.id, to: "closed" })).status).toBe(409);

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
    expect(task()).toMatchObject({ status: "running", session: "cli1", place: "folder" });
    await hook("Stop", { last_assistant_message: "แก้แล้ว ตรวจด้วย bun test" });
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

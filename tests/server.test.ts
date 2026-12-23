import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentOptions } from "../src/agent";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { sandbox } from "./fixtures";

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

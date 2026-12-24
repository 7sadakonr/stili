import { expect, test, setDefaultTimeout } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentOptions } from "../src/agent";
import * as arctri from "../src/arctri";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { autoTeam } from "../src/teams";
import { sandbox } from "./fixtures";

setDefaultTimeout(30_000);

const until = async (f: () => Promise<boolean> | boolean) => { for (let i = 0; i < 500 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };
const block = (v: object) => `\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
const OWN = "a".repeat(48), NEW = "b".repeat(48);

/** Arctri ปลอม จดทุกคำสั่งที่ได้รับ */
function fakeArctri(cwd: () => string, spawnError?: string) {
  const calls: { tool: string; token: string; args: Record<string, string> }[] = [];
  let tabs = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const tool = new URL(req.url).pathname.replace("/cli/", "");
      const token = (req.headers.get("authorization") ?? "").replace("Bearer ", "");
      calls.push({ tool, token, args: Object.fromEntries(new URLSearchParams(await req.text())) });
      if (tool === "whoami") return Response.json({ session: "own-tab", workspace: "w", cwd: { env: "local", path: cwd() } });
      if (tool === "agent_spawn") return spawnError ? new Response(`${spawnError} ${token}`, { status: 422 }) : Response.json({ id: `tab-${++tabs}` });
      return new Response("ok");
    },
  });
  const of = (tool: string) => calls.filter((c) => c.tool === tool);
  return { url: `http://127.0.0.1:${server.port}/mcp`, calls, of, stop: () => server.stop(true) };
}

/** server แบบ tabs กับ claude ของผู้ใช้หนึ่งตัวที่อยู่ในแท็บ Arctri */
async function setup(config: Partial<store.Config> = {}, spawnError?: string) {
  const { root, repo } = sandbox();
  store.saveConfig({ run: "tabs", ...config });
  const p = store.addProject(repo);
  const fake = fakeArctri(() => repo, spawnError);
  const spawned: string[] = [];
  const agent = (o: AgentOptions) => (spawned.push(o.role), { busy: false, ask: () => new Promise<string>(() => {}), say() {}, interrupt() {}, kill() {} });
  const sessions: { sessionId: string; cwd: string; pid: number; kind: string; status: string }[] = [];
  const open = (sessionId: string) => sessions.push({ sessionId, cwd: repo, pid: sessions.length + 1, kind: "interactive", status: "idle" });
  open("own");
  const s = createServer({ port: 0, token: "secret", wakeHoldMs: 20_000, graceMs: 0, list: async () => [...sessions], deps: { agent } });
  const base = `http://127.0.0.1:${s.port}`;
  const post = async (path: string, body: object) => (await (await fetch(base + path, { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const state = async () => (await (await fetch(`${base}/api/state`, { headers: { authorization: "Bearer secret" } })).json()) as any;
  const tabs: Record<string, arctri.Tab> = { own: { session: "own-tab", url: fake.url, token: OWN } };
  const from = (sid: string) => ({ session_id: sid, cwd: repo, orchestrates: false, arctri: tabs[sid] });
  const hook = async (sid: string, event: string, extra: object = {}) => (await post("/api/hook", { ...from(sid), hook_event_name: event, ...extra })).output;
  const wake = (sid: string) => (post("/api/wake", from(sid)) as Promise<{ message: string | null }>).catch(() => ({ message: null }));
  const watch = new AbortController();
  await fetch(`${base}/api/stream`, { headers: { authorization: "Bearer secret" }, signal: watch.signal });
  const link = async (sid: string) => {
    const woken = wake(sid);
    await until(async () => (await state()).terminals.sessions.find((x: any) => x.sessionId === sid)?.linked);
    return { woken };
  };
  /** claude ในแท็บที่ stili เปิด เริ่มพิมพ์คำทักทายแล้ว */
  const arrive = async (sid: string, tab: string) => {
    open(sid);
    tabs[sid] = { session: tab, url: fake.url, token: NEW };
    await hook(sid, "UserPromptSubmit", { prompt: "ตอบว่า พร้อม" });
    return link(sid);
  };
  const add = (body: object = {}) => post("/api/tasks", { projectId: p.id, title: "ตะกร้า", ...body });
  const card = (title: string) => store.allTasks().find((t) => t.title === title)!;
  return { s, root, repo, p, fake, post, state, hook, link, arrive, add, card, spawned, close: () => { watch.abort(); s.stop(); fake.stop(); } };
}

const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
  const f = join(dir, n);
  return statSync(f).isDirectory() ? files(f) : [f];
});

test("opens one worker tab, hands it the card after the greeting, and reports the card", async () => {
  const t = await setup({ arctriTabs: 1 });
  try {
    await t.link("own");
    await t.add();
    await t.add({ title: "ใบที่สอง" });
    await until(() => t.fake.of("agent_spawn").length === 1);
    expect(t.fake.of("agent_spawn")[0]).toMatchObject({ token: OWN, args: { agent: "claude-code" } });
    await until(() => store.openedTabs().length === 1);
    const { woken } = await t.arrive("new", "tab-1");
    await until(async () => (await t.state()).terminals.sessions.find((x: any) => x.sessionId === "new")?.worker);
    // ยังทักทายไม่จบ ห้ามได้การ์ด
    await Bun.sleep(1300);
    expect(t.card("ตะกร้า").status).toBe("queued");
    expect(t.fake.of("agent_report_status")).toEqual([]);
    const second = t.link("new");
    await woken;
    await t.hook("new", "Stop", { last_assistant_message: "พร้อม", background_tasks: [] });
    expect((await (await second).woken).message).toContain("ตะกร้า");
    expect(t.card("ตะกร้า")).toMatchObject({ status: "running", session: "new" });
    await until(() => t.fake.of("agent_report_status").length === 1);
    expect(t.fake.of("agent_report_status")[0]).toMatchObject({ token: NEW, args: { state: "working" } });
    expect(t.fake.of("agent_report_status")[0]!.args.message).toContain(`ตะกร้า · ${t.card("ตะกร้า").ws!.branch}`);

    const third = t.link("new");
    await t.hook("new", "Stop", { last_assistant_message: block({ action: "done", title: "ตะกร้า", summary: "เสร็จ" }), background_tasks: [] });
    await until(() => t.fake.of("agent_report_status").some((c) => c.args.state === "done"));
    // ใบที่สองเข้าแท็บเดิม แล้วติดปัญหา
    expect((await (await third).woken).message).toContain("ใบที่สอง");
    await t.hook("new", "Stop", { last_assistant_message: block({ action: "escalate", reason: "ติดสิทธิ์\nรายละเอียด" }), background_tasks: [] });
    await until(() => t.fake.of("agent_report_status").some((c) => c.args.state === "blocked"));
    const blocked = t.fake.of("agent_report_status").find((c) => c.args.state === "blocked")!;
    expect(blocked.args.message).toContain("ติดสิทธิ์");
    expect(blocked.args.message).not.toContain("รายละเอียด");
    expect(t.fake.of("agent_spawn")).toHaveLength(1);
    expect(t.spawned).toEqual([]);

    const shown = JSON.stringify(await t.state());
    const saved = files(t.root).map((f) => readFileSync(f, "latin1")).join("\n");
    for (const token of [OWN, NEW]) {
      expect(shown).not.toContain(token);
      expect(saved).not.toContain(token);
    }
  } finally {
    t.close();
  }
}, 30_000);

test("a refused spawn falls back to the background and is not retried every tick", async () => {
  const t = await setup({}, "ปฏิเสธ");
  const logged: string[] = [], error = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    await t.link("own");
    await t.add();
    await until(() => t.spawned.length > 0);
    expect(t.card("ตะกร้า")).toMatchObject({ status: "running" });
    expect(t.card("ตะกร้า").session).toBeUndefined();
    await t.add({ title: "ใบที่สอง" });
    await Bun.sleep(2500);
    expect(t.fake.of("agent_spawn")).toHaveLength(1);
    expect(logged.join("\n")).toContain("ปฏิเสธ");
    expect(logged.join("\n")).not.toContain(OWN);
  } finally {
    console.error = error;
    t.close();
  }
}, 30_000);

test("no tab is opened when turned off or outside tabs mode", async () => {
  for (const config of [{ arctriTabs: 0 }, { run: "auto" as const }]) {
    const t = await setup(config);
    try {
      await t.link("own");
      // โฟลเดอร์จริงไม่ถูกส่งเข้า claude ของผู้ใช้ในโหมด auto
      store.addTask(t.p, { title: "ในโฟลเดอร์จริง", place: "folder", source: "web", team: autoTeam(), auto: true });
      t.s.tick();
      await until(() => t.spawned.length > 0);
      expect(t.fake.of("agent_spawn")).toEqual([]);
    } finally {
      t.close();
    }
  }
}, 30_000);

test("only a local Arctri tab of the same project is used", async () => {
  const tab = { session: "tab-1", url: "http://127.0.0.1:1234/mcp", token: OWN };
  expect(arctri.valid(tab)).toEqual(tab);
  expect(arctri.fromEnv({ ARCTRI_SESSION: tab.session, ARCTRI_MCP_URL: tab.url, ARCTRI_MCP_TOKEN: OWN })).toEqual(tab);
  for (const bad of [{ url: "http://example.com:80/mcp" }, { url: "http://127.0.0.1:1/mcp?x" }, { token: "abc" }, { session: "a b" }, { session: "" }])
    expect(arctri.valid({ ...tab, ...bad })).toBeUndefined();
  expect(arctri.valid(undefined)).toBeUndefined();

  const { root, repo } = sandbox();
  const fake = fakeArctri(() => root);
  try {
    const caller = { ...tab, url: fake.url };
    await expect(arctri.open([caller], repo)).rejects.toThrow("คนละโฟลเดอร์");
    expect(fake.of("agent_spawn")).toEqual([]);
    expect(await arctri.report(caller, "done", `ก\n${"ข".repeat(300)}`)).toBe(true);
    expect(fake.of("agent_report_status")[0]!.args.message).toHaveLength(200);
    expect(await arctri.report({ ...caller, url: "http://127.0.0.1:1/mcp" }, "done", "x")).toBe(false);
  } finally {
    fake.stop();
  }
});

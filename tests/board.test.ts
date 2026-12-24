// การลากการ์ด, การหยิบจาก Backlog, โหมดของ Orchestrator และไฟล์แนบ
import { expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentLike, type AgentOptions } from "../src/agent";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { sandbox, sh } from "./fixtures";

setDefaultTimeout(30_000);

const block = (v: object) => "```json\n" + JSON.stringify(v) + "\n```";
const assign = (n: number) => block({ action: "assign", tasks: Array.from({ length: n }, (_, i) => ({ id: String(i + 1), title: `งาน ${i + 1}`, accept: "มีไฟล์", instructions: "ทำ" })) });
const done = (found: object[] = []) => block({ action: "done", title: "feat: เสร็จ", summary: "ทำแล้ว", found });
const pass = block({ pass: true, reason: "ดูแล้ว" });
const until = async (f: () => unknown) => { for (let i = 0; i < 250 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };

type Say = (o: AgentOptions, text: string) => string | Promise<string>;
function start(say: Say, extra: Partial<Parameters<typeof createServer>[0]> = {}) {
  const heard: { role: string; text: string; model: string }[] = [];
  const agent = (o: AgentOptions): AgentLike => {
    let die = () => {};
    return {
      busy: false,
      ask: (text) => new Promise<string>((resolve, reject) => {
        die = () => reject(new Error("ถูกหยุด"));
        o.onSession?.(`s-${o.role}`);
        heard.push({ role: o.role, text, model: o.model });
        Promise.resolve(say(o, text)).then(resolve, reject);
      }),
      say() {}, interrupt() {}, kill: () => die(),
    };
  };
  const server = createServer({ port: 0, token: "t", list: async () => [], pickDelayMs: 3_600_000, ...extra, deps: { agent, ...extra.deps } });
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { authorization: "Bearer t" };
  const api = async (path: string, body?: object) => {
    const r = await fetch(base + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { ...auth, "content-type": "application/json" } });
    return { status: r.status, data: (await r.json()) as any };
  };
  return { server, base, auth, api, heard };
}
const never = () => new Promise<string>(() => {});
const project = () => { const s = sandbox(); return { ...s, p: store.addProject(s.repo) }; };
const task = (id: string) => store.findTask(id)!;

test("dragging between columns starts, stops and keeps the work", async () => {
  const { p } = project();
  const { server, api, heard } = start((o) => {
    if (o.role === "advisor") return assign(1);
    writeFileSync(join(o.cwd, "half.txt"), "x");
    return never();
  });
  try {
    const t = (await api("/api/tasks", { projectId: p.id, title: "ก", backlog: true })).data;
    const move = (to: string) => api("/api/tasks/move", { taskId: t.id, to });
    await move("running");
    await until(() => heard.some((h) => h.role === "w1"));
    await move("backlog");
    expect(task(t.id)).toMatchObject({ status: "backlog", hold: true, manual: true });
    // ทำต่อจากเดิม ไม่แบ่งงานใหม่
    await move("running");
    await until(() => heard.filter((h) => h.role === "w1").length === 2);
    expect(heard.filter((h) => h.role === "advisor")).toHaveLength(1);
    expect(task(t.id)).toMatchObject({ status: "running", hold: false, manual: false });
    await move("done");
    expect(task(t.id)).toMatchObject({ status: "done", manual: true });
    // รีวิวกลับมาทำต่อต้องมีคำสั่ง
    expect((await move("running")).data).toMatchObject({ needsText: true, merged: false });
    await move("closed");
    expect(task(t.id).status).toBe("closed");
    expect((await api("/api/say", { taskId: t.id, text: "ต่อ" })).status).toBe(409);
    expect((await api("/api/say", { taskId: t.id, text: "ต่อ", reopen: true, startNow: true })).status).toBe(200);
    await until(() => heard.some((h) => h.role === "advisor" && h.text.startsWith("ต่อ")));
  } finally {
    server.stop();
  }
});

test("starting by hand ignores the task limit but not blockers", async () => {
  const { p } = project();
  store.saveConfig({ maxTasks: 1 });
  const { server, api } = start(never);
  try {
    const add = async (title: string, extra: object = {}) => (await api("/api/tasks", { projectId: p.id, title, teamId: "solo", ...extra })).data;
    const first = await add("หนึ่ง");
    const second = await add("สอง");
    const third = await add("สาม", { blockedBy: [first.id] });
    await until(() => task(first.id).status === "running");
    expect(task(second.id).status).toBe("queued");
    expect((await api("/api/tasks/move", { taskId: third.id, to: "running" })).status).toBe(409);
    await api("/api/tasks/move", { taskId: second.id, to: "running" });
    await until(() => task(second.id).status === "running");
    expect(task(first.id).status).toBe("running");
  } finally {
    server.stop();
  }
});

test("an idle project picks one backlog card at a time, skipping held, new and switched off ones", async () => {
  const { p } = project();
  const { server, api } = start(never, { pickDelayMs: 0 });
  try {
    await api("/api/settings", { projectId: p.id, autoPick: false });
    const add = async (title: string, priority: number) => (await api("/api/tasks", { projectId: p.id, title, priority, backlog: true, teamId: "solo" })).data;
    const low = await add("ต่ำ", 4);
    const held = await add("พัก", 1);
    const high = await add("สูง", 2);
    await api("/api/tasks/update", { taskId: held.id, hold: true });
    server.tick();
    expect(task(high.id).status).toBe("backlog");
    await api("/api/settings", { projectId: p.id, autoPick: true });
    await until(() => task(high.id).status === "running");
    server.tick();
    expect([task(low.id).status, task(held.id).status]).toEqual(["backlog", "backlog"]);
  } finally {
    server.stop();
  }
  // การ์ดที่เพิ่งเพิ่มยังไม่ถูกหยิบ
  const other = project();
  const later = start(never, { pickDelayMs: 60_000 });
  try {
    const t = (await later.api("/api/tasks", { projectId: other.p.id, title: "ใหม่", backlog: true })).data;
    later.server.tick();
    expect(task(t.id).status).toBe("backlog");
  } finally {
    later.server.stop();
  }
});

test("team size limits how many workers run together", async () => {
  const { p } = project();
  let working = 0, peak = 0;
  const release: (() => void)[] = [];
  const { server, api, heard } = start(async (o) => {
    if (o.role === "advisor") return heard.filter((h) => h.role === "advisor").length === 1 ? assign(4) : done();
    if (o.role === "reviewer") return pass;
    peak = Math.max(peak, ++working);
    await new Promise<void>((r) => release.push(r));
    working--;
    writeFileSync(join(o.cwd, `${o.role}.txt`), o.role);
    return "เขียนแล้ว";
  });
  try {
    await api("/api/settings", { teamSize: 2 });
    expect((await api("/api/state")).data.settings).toEqual({ teamSize: 2, permissionModel: "haiku", run: "auto", allowAll: false, unattended: false });
    const t = (await api("/api/tasks", { projectId: p.id, title: "สี่งาน" })).data;
    await until(() => release.length === 2);
    await Bun.sleep(100);
    expect(task(t.id).steps!.map((s) => [s.status, s.slot])).toEqual([["doing", 1], ["doing", 2], ["todo", undefined], ["todo", undefined]]);
    expect(heard[0]!.text).toBeTruthy();
    for (let i = 0; i < 4; i++) { await until(() => release.length); release.shift()!(); }
    await until(() => ["done", "escalated"].includes(task(t.id).status));
    expect(peak).toBe(2);
  } finally {
    server.stop();
  }
});

test("a goal becomes ordered cards, and found work opens cards only one level deep", async () => {
  const { p } = project();
  let goal = true;
  const { server, api } = start((o) => {
    if (o.role !== "advisor") { writeFileSync(join(o.cwd, "a.txt"), o.role); return o.role === "reviewer" ? pass : "ทำแล้ว"; }
    if (goal) { goal = false; return block({ action: "cards", cards: [{ id: "2", title: "หลัง", body: "ข", after: ["1"] }, { id: "1", title: "ก่อน", body: "ก", priority: 1 }] }); }
    return never();
  });
  try {
    const t = (await api("/api/tasks", { projectId: p.id, title: "เป้าหมาย", mode: "goal" })).data;
    await until(() => task(t.id).status === "closed");
    const cards = store.tasks(p).filter((c) => c.openedBy);
    const first = cards.find((c) => c.title === "ก่อน")!, second = cards.find((c) => c.title === "หลัง")!;
    expect(first).toMatchObject({ openedBy: { kind: "goal", task: t.id }, priority: 1, auto: true });
    expect(second.blockedBy).toEqual([first.id]);
    await until(() => task(first.id).status === "running");
    expect(task(second.id).status).toBe("queued");
  } finally {
    server.stop();
  }

  const other = project();
  const found = [{ title: "บั๊กที่เจอ", body: "x" }, { title: "บั๊กที่เจอ", body: "ซ้ำ" }];
  let step = 0;
  const b = start((o) => {
    if (o.role === "advisor") return ++step === 1 ? assign(1) : step === 2 ? done(found) : step === 3 ? assign(1) : done([{ title: "ต่อไปอีก", body: "y" }]);
    if (o.role === "reviewer") return pass;
    writeFileSync(join(o.cwd, `${step}.txt`), "x");
    return "ทำแล้ว";
  }, { deps: { openPr: async () => "https://example.com/pull/1" } });
  try {
    const t = (await b.api("/api/tasks", { projectId: other.p.id, title: "หลัก" })).data;
    await until(() => store.tasks(other.p).length === 2);
    const child = store.tasks(other.p)[1]!;
    expect(child).toMatchObject({ title: "บั๊กที่เจอ", openedBy: { kind: "found", task: t.id } });
    await until(() => ["pr", "done"].includes(task(child.id).status));
    expect(store.tasks(other.p)).toHaveLength(2);
  } finally {
    b.server.stop();
  }
});

test("plan mode waits for approval, then runs the planned steps", async () => {
  const { p } = project();
  const { server, api, heard } = start((o) => {
    if (o.role === "advisor") return heard.filter((h) => h.role === "advisor").length === 1 ? assign(1) : done();
    if (o.role === "reviewer") return pass;
    writeFileSync(join(o.cwd, "planned.txt"), "x");
    return "ทำแล้ว";
  }, { deps: { openPr: async () => "https://example.com/pull/1" } });
  try {
    const t = (await api("/api/tasks", { projectId: p.id, title: "วางแผน", mode: "plan", model: "haiku" })).data;
    await until(() => task(t.id).awaiting === "plan");
    expect(task(t.id).status).toBe("escalated");
    expect(heard.map((h) => [h.role, h.model])).toEqual([["advisor", "haiku"]]);
    await api("/api/tasks/move", { taskId: t.id, to: "running" });
    await until(() => task(t.id).status === "pr");
    expect(heard.some((h) => h.role === "w1")).toBe(true);
  } finally {
    server.stop();
  }
});

test("closing the server leaves an AI task to be picked up by the next one", async () => {
  const { p } = project();
  const first = start(never);
  const t = (await first.api("/api/tasks", { projectId: p.id, title: "ค้าง" })).data;
  await until(() => first.heard.length === 1);
  first.server.stop();
  await Bun.sleep(50);
  expect(task(t.id).status).toBe("running");
  const second = start(never);
  try {
    expect(task(t.id)).toMatchObject({ status: "queued", followup: { resume: true } });
  } finally {
    second.server.stop();
  }
});

test("attachments are stored safely, shown only when they are images, and handed to the agent", async () => {
  const { p, repo } = project();
  const { server, api, base, auth, heard } = start(never);
  const upload = (name: string, data: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/upload?projectId=${p.id}&name=${encodeURIComponent(name)}`, { method: "POST", body: data, headers: { ...auth, "content-type": "application/octet-stream", ...headers } });
  try {
    expect((await upload("a.png", "x", { origin: "http://evil.example" })).status).toBe(403);
    expect((await upload("a.png", "x", { "content-type": "text/plain" })).status).toBe(403);
    expect((await upload("a.png", "x", { authorization: "Bearer no" })).status).toBe(401);
    const image = (await (await upload("../../รูป หน้าจอ.png", "png")).json()) as { id: string; name: string };
    expect(image.name).toBe("รูป หน้าจอ.png");
    const page = (await (await upload("x.svg", "<svg/>")).json()) as { id: string };
    const get = (id: string) => fetch(`${base}/api/upload?projectId=${p.id}&id=${encodeURIComponent(id)}`, { headers: auth });
    expect((await get(image.id)).headers.get("x-content-type-options")).toBe("nosniff");
    expect((await get(page.id)).status).toBe(404);
    expect((await get("../tasks.json")).status).toBe(404);
    expect((await api("/api/tasks", { projectId: p.id, title: "x", attachments: ["../../x.png"] })).status).toBe(400);
    expect(sh(repo, "git", "status", "--porcelain")).toBe("");
    const t = (await api("/api/tasks", { projectId: p.id, title: "ดูรูป", attachments: [image.id] })).data;
    await until(() => heard.length);
    const path = task(t.id).attachments![0]!.path;
    expect(existsSync(path) && readFileSync(path, "utf8")).toBe("png");
    expect(heard[0]!.text).toContain(path);
  } finally {
    server.stop();
  }
});

test("@ lists project files, / lists skills and a mentioned skill reaches the agent", async () => {
  const { p, repo } = project();
  sh(repo, "mkdir", "-p", ".claude/skills/deploy");
  writeFileSync(join(repo, ".claude/skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: ขั้นตอน deploy\n---\nx\n");
  const { server, api, heard } = start(never);
  try {
    expect((await api(`/api/files?projectId=${p.id}&q=sum`)).data).toEqual(["sum.js", "sum.test.js"]);
    expect((await api(`/api/skills?projectId=${p.id}`)).data).toContainEqual({ name: "deploy", description: "ขั้นตอน deploy" });
    // คำสั่งจาก terminal ลง Backlog
    const added = (await api("/api/tasks", { path: repo, title: "ปล่อยรุ่น /deploy", backlog: true })).data;
    expect(added).toMatchObject({ status: "backlog", openedBy: { kind: "terminal" }, source: "cli" });
    await api("/api/tasks/move", { taskId: added.id, to: "running" });
    await until(() => heard.length);
    expect(heard[0]!.text).toContain(join(".claude", "skills", "deploy", "SKILL.md"));
  } finally {
    server.stop();
  }
});

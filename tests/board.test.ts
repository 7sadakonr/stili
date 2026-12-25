// การลากการ์ด, การหยิบจาก Backlog และการ์ดที่เจอระหว่างทำ
import { expect, test, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { autoTeam } from "../src/teams";
import { done, listed, sandbox, terminal, type Reply } from "./fixtures";

setDefaultTimeout(30_000);

const until = async (f: () => unknown) => { for (let i = 0; i < 250 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };

/** server กับ repo จริง และ claude หนึ่งตัวถ้าให้ reply มา */
function start(repo: string, reply?: Reply, extra: Partial<Parameters<typeof createServer>[0]> = {}) {
  const server = createServer({ port: 0, token: "t", list: async () => (reply ? listed(repo, "cli1") : []), pickDelayMs: 3_600_000, idleMs: 0, ...extra });
  const api = async (path: string, body?: object) => {
    const r = await fetch(`http://127.0.0.1:${server.port}${path}`, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { authorization: "Bearer t", "content-type": "application/json" } });
    return { status: r.status, data: (await r.json()) as any };
  };
  const claude = reply ? terminal(server.port, repo, reply) : undefined;
  return { server, api, claude: claude!, heard: claude?.heard ?? [] };
}
const project = () => { const s = sandbox(); return { ...s, p: store.addProject(s.repo) }; };
const task = (id: string) => store.findTask(id)!;

test("dragging between columns starts, stops and keeps the work", async () => {
  const { p, repo } = project();
  const { server, api, heard, claude } = start(repo, (_m, dir) => { writeFileSync(join(dir, "half.txt"), "x"); });
  try {
    const t = (await api("/api/tasks", { projectId: p.id, title: "ก", backlog: true })).data;
    const move = (to: string) => api("/api/tasks/move", { taskId: t.id, to });
    await move("running");
    await until(() => heard.length === 1);
    await move("backlog");
    expect(task(t.id)).toMatchObject({ status: "backlog", hold: true, manual: true });
    // claude ตัวเดิมรับต่อ
    await claude.hook("Stop", { last_assistant_message: "หยุดแล้ว", background_tasks: [] });
    await move("running");
    await until(() => heard.length === 2);
    expect(task(t.id)).toMatchObject({ status: "running", hold: false, manual: false });
    await move("done");
    expect(task(t.id)).toMatchObject({ status: "done", manual: true });
    // รีวิวกลับมาทำต่อต้องมีคำสั่ง
    expect((await move("running")).data).toMatchObject({ needsText: true, merged: false });
    await move("closed");
    expect(task(t.id).status).toBe("closed");
    expect((await api("/api/say", { taskId: t.id, text: "ต่อ" })).status).toBe(409);
  } finally {
    server.stop();
  }
});

test("starting by hand does not ignore blockers", async () => {
  const { p, repo } = project();
  const { server, api } = start(repo);
  try {
    const first = (await api("/api/tasks", { projectId: p.id, title: "หนึ่ง" })).data;
    const third = (await api("/api/tasks", { projectId: p.id, title: "สาม", backlog: true })).data;
    store.updateTask(third.id, { blockedBy: [first.id] });
    expect((await api("/api/tasks/move", { taskId: third.id, to: "running" })).status).toBe(409);
  } finally {
    server.stop();
  }
});

test("an idle project picks one backlog card at a time, skipping held, new and switched off ones", async () => {
  const { p, repo } = project();
  const { server, api } = start(repo, undefined, { pickDelayMs: 0 });
  try {
    store.setAutoPick(p.id, false);
    const add = async (title: string, priority: number) => store.updateTask((await api("/api/tasks", { projectId: p.id, title, backlog: true })).data.id, { priority });
    const low = await add("ต่ำ", 4);
    const held = await add("พัก", 1);
    const high = await add("สูง", 2);
    store.updateTask(held.id, { hold: true });
    server.tick();
    expect(task(high.id).status).toBe("backlog");
    store.setAutoPick(p.id, true);
    server.tick();
    await until(() => task(high.id).status === "queued");
    server.tick();
    expect([task(low.id).status, task(held.id).status]).toEqual(["backlog", "backlog"]);
  } finally {
    server.stop();
  }
  // การ์ดที่เพิ่งเพิ่มยังไม่ถูกหยิบ
  const other = project();
  const later = start(other.repo, undefined, { pickDelayMs: 60_000 });
  try {
    const t = (await later.api("/api/tasks", { projectId: other.p.id, title: "ใหม่", backlog: true })).data;
    later.server.tick();
    expect(task(t.id).status).toBe("backlog");
  } finally {
    later.server.stop();
  }
});

test("work found along the way opens cards only one level deep", async () => {
  const { p, repo } = project();
  let turn = 0;
  const { server, api } = start(repo, (_m, dir) => {
    writeFileSync(join(dir, `${++turn}.txt`), "x");
    return done({ found: turn === 1 ? [{ title: "บั๊กที่เจอ", body: "x" }, { title: "บั๊กที่เจอ", body: "ซ้ำ" }] : [{ title: "ต่อไปอีก", body: "y" }] });
  }, { deps: { openPr: async () => "https://example.com/pull/1" } });
  try {
    const t = (await api("/api/tasks", { projectId: p.id, title: "หลัก" })).data;
    await until(() => store.tasks(p).length === 2);
    const child = store.tasks(p)[1]!;
    expect(child).toMatchObject({ title: "บั๊กที่เจอ", openedBy: { kind: "found", task: t.id } });
    await until(() => ["pr", "done"].includes(task(child.id).status));
    expect(store.tasks(p)).toHaveLength(2);
  } finally {
    server.stop();
  }
});

test("a card running in a terminal stays with it when the server restarts", async () => {
  const { p, repo } = project();
  const first = start(repo, () => {});
  const t = (await first.api("/api/tasks", { projectId: p.id, title: "ค้าง" })).data;
  await until(() => first.heard.length === 1);
  first.server.stop();
  await Bun.sleep(50);
  const second = start(repo);
  try {
    expect(task(t.id)).toMatchObject({ status: "running", session: "cli1" });
  } finally {
    second.server.stop();
  }
});

test("a card left running without a terminal by an older version goes back to the queue", () => {
  const { p, repo } = project();
  const t = store.addTask(p, { title: "เก่า", source: "web", team: autoTeam(), auto: true });
  store.updateTask(t.id, { status: "running" });
  const { server } = start(repo);
  try {
    expect(task(t.id)).toMatchObject({ status: "queued", followup: { resume: true } });
  } finally {
    server.stop();
  }
});

test("a card added from the terminal goes to Backlog of that folder's project", async () => {
  const { repo } = project();
  const { server, api } = start(repo);
  try {
    const added = (await api("/api/tasks", { path: repo, title: "ปล่อยรุ่น", backlog: true })).data;
    expect(added).toMatchObject({ status: "backlog", openedBy: { kind: "terminal" }, source: "cli" });
  } finally {
    server.stop();
  }
});

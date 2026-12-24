// agent สั่งรอการ์ดอื่นเอง แล้วทำต่อเมื่อใบนั้นเสร็จ
import { expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { again, brief } from "../src/cli";
import * as git from "../src/git";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { autoTeam } from "../src/teams";
import { parseVerdict } from "../src/verdict";
import { listed, sandbox, sh, terminal } from "./fixtures";

setDefaultTimeout(30_000);

const block = (v: object) => "```json\n" + JSON.stringify(v) + "\n```";
const wait = (...keys: string[]) => block({ action: "wait", for: keys, reason: "ต้องใช้ voteSound.ts" });
const done = block({ action: "done", title: "feat: เสร็จ", summary: "ทำแล้ว" });
const until = async (f: () => unknown) => { for (let i = 0; i < 500 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };
const now = (t: store.Task) => store.findTask(t.id)!;
const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");

type Reply = string | ((dir: string) => string);
/** server จริงกับ repo จริง claude ใน terminal ตอบตามลำดับ replies ครบแล้วค้างไว้ */
function setup(replies: Reply[] = []) {
  const s = sandbox();
  const p = store.addProject(s.repo);
  const merged = new Set<string>();
  const heard: { text: string; cwd: string }[] = [];
  const open = { cli: false };
  const serve = (auto = true) => {
    open.cli ||= auto;
    const app = createServer({
      port: 0, token: "t", wakeHoldMs: 20_000, pickDelayMs: 3_600_000, idleMs: 0,
      list: async () => (open.cli ? listed(s.repo, "cli1") : []),
      deps: { merged: async (_p, t) => (merged.has(t.id) ? "merged" : "open"), openPr: async (ws, t, title, body) => { await git.commit(ws, title, body); return `https://pr/${t.id}`; } },
    });
    if (auto) terminal(app.port, s.repo, (text, cwd) => {
      heard.push({ text, cwd });
      const next = replies.shift();
      return typeof next === "function" ? next(cwd) : next;
    });
    const headers = { authorization: "Bearer t", "content-type": "application/json" };
    const api = async (path: string, body?: object) =>
      (await (await fetch(`http://127.0.0.1:${app.port}${path}`, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers })).json()) as any;
    /** หน้าเว็บที่เปิดใหม่ทำให้ server อ่านรายชื่อ session */
    const watch = async () => {
      const page = new AbortController();
      await fetch(`http://127.0.0.1:${app.port}/api/stream`, { headers, signal: page.signal });
      page.abort();
    };
    return { app, api, watch, add: async (title: string, extra: object = {}): Promise<store.Task> => api("/api/tasks", { projectId: p.id, title, ...extra }) };
  };
  /** การ์ดที่เปิด PR ไว้พร้อมไฟล์ */
  const prCard = async (title: string, file = "voteSound.ts", content = "sound\n") => {
    const t = store.addTask(p, { title, source: "web", team: autoTeam(), auto: true, backlog: true });
    const ws = await git.prepare(p, t);
    writeFileSync(join(ws.dir, file), content);
    await git.commit(ws, title, title);
    return store.updateTask(t.id, { status: "pr", prUrl: `https://pr/${t.id}`, ws });
  };
  const mergePr = (t: store.Task, push = true) => {
    sh(s.repo, "git", "merge", "-q", "--no-ff", "--no-edit", now(t).ws!.branch!);
    if (push) sh(s.repo, "git", "push", "-q", "origin", "main");
    merged.add(t.id);
  };
  const key = (t: store.Task) => store.taskKey(p, now(t));
  return { ...s, p, open, serve, prCard, mergePr, key, heard, replies };
}

test("wait is parsed only with card keys and a reason, and the prompts explain it", () => {
  expect(parseVerdict(block({ action: "wait", for: [" VOT-4 ", "VOT-4", "VOT-5"], reason: " x " }))).toEqual({ action: "wait", for: ["VOT-4", "VOT-5"], reason: "x" });
  for (const bad of [{ for: [] }, { for: "VOT-4" }, { for: ["VOT-4", 5] }, { for: [" "] }, {}, { for: ["VOT-4"], reason: " " }, { for: ["VOT-4"], reason: undefined }])
    expect(parseVerdict(block({ action: "wait", reason: "x", ...bad }))).toBeNull();

  const s = sandbox();
  const p = store.addProject(s.repo);
  const t = store.addTask(p, { title: "ก", source: "web", team: autoTeam() });
  for (const text of [brief(p, t), again(p, t, "ต่อ")]) {
    expect(text).toContain('{"action":"wait"');
    expect(text).toContain("ห้ามใช้ needs_info หรือ escalate เพื่อขอให้คน merge");
  }
});

test("a waiting card queues itself, then continues in the same worktree with the merged file and its earlier work", async () => {
  const t = setup([(dir) => {
    writeFileSync(join(dir, "half.txt"), "half");
    writeFileSync(join(dir, "mine.txt"), "mine");
    sh(dir, "git", "add", "-A");
    sh(dir, "git", "commit", "-qm", "half");
    return wait("rep-1");
  }]);
  const a = await t.prCard("เสียงโหวต");
  const { app, add } = t.serve();
  try {
    const b = await add("แก้เสียง");
    await until(() => now(b).wait);
    expect(now(b)).toMatchObject({ status: "queued", blockedBy: [a.id], waited: [a.id], wait: { for: ["REP-1"], reason: "ต้องใช้ voteSound.ts" }, followup: { member: "cli" } });
    expect(now(b).reason).toBeUndefined();
    expect(now(b).followup!.resume).toBeUndefined();
    const dir = now(b).ws!.dir;
    app.tick();
    expect(t.heard).toHaveLength(1);

    t.mergePr(a);
    await app.sweep();
    await until(() => t.heard.length === 2);
    expect(now(a).status).toBe("closed");
    expect(now(b).status).toBe("running");
    expect(now(b).wait).toBeUndefined();
    expect(t.heard[1]!.cwd).toBe(dir);
    expect(t.heard[1]!.text).toContain("ไม่ต้องรอ REP-1 แล้ว");
    expect(["voteSound.ts", "half.txt", "mine.txt"].map((f) => existsSync(join(dir, f)))).toEqual([true, true, true]);
    expect(now(b).ws!.from).toBe(sh(t.repo, "git", "rev-parse", "main"));
  } finally {
    app.stop();
  }
}, 30_000);

test("a card with no work of its own fast-forwards and does not open an empty PR; a user message during the wait is kept", async () => {
  const t = setup([wait("REP-1"), done]);
  const a = await t.prCard("เสียงโหวต");
  const { app, api, add } = t.serve();
  try {
    const b = await add("แก้เสียง");
    await until(() => now(b).wait);
    await api("/api/stop", { taskId: b.id });
    await api("/api/say", { taskId: b.id, text: "ใช้เสียงสั้น" });
    expect(now(b)).toMatchObject({ status: "queued", wait: { for: ["REP-1"] } });
    t.mergePr(a, false);
    await app.sweep();
    await until(() => now(b).status === "done");
    // merge ในเครื่องที่ยังไม่ push ก็ต้องเห็นไฟล์
    expect(existsSync(join(now(b).ws!.dir, "voteSound.ts"))).toBe(true);
    expect(t.heard[1]!.text).toContain("\nใช้เสียงสั้น");
    expect(t.heard[1]!.text).toContain("ไม่ต้องรอ REP-1 แล้ว");
    expect(now(b).prUrl).toBeUndefined();
  } finally {
    app.stop();
  }
}, 30_000);

test("wrong, own and circular keys are explained once, then escalate", async () => {
  const t = setup();
  const { app, add } = t.serve();
  try {
    const first = await t.prCard("แรก");
    for (const [asked, why] of [["REP-99", "ไม่พบการ์ด REP-99"], ["self", "รอตัวเองไม่ได้"], ["REP-1", "เป็นวง"]] as const) {
      const at = t.heard.length;
      const say = () => wait(asked === "self" ? t.key(store.allTasks().at(-1)!) : asked);
      t.replies.push(() => { store.updateTask(first.id, { blockedBy: [store.allTasks().at(-1)!.id] }); return say(); }, say);
      const card = await add(`ขอรอ ${asked}`);
      await until(() => now(card).status === "escalated");
      expect(t.heard).toHaveLength(at + 2);
      expect(t.heard[at + 1]!.text).toContain(why);
      expect(now(card).reason).toContain(why);
      expect(now(card).waitErrors).toBeUndefined();
      expect(now(card).wait).toBeUndefined();
    }
  } finally {
    app.stop();
  }
}, 30_000);

test("waiting for a closed card continues at once, and asking for it again escalates with the reason", async () => {
  const t = setup([wait("REP-1"), wait("REP-1")]);
  const a = await t.prCard("เสียงโหวต");
  t.mergePr(a);
  store.updateTask(a.id, { status: "closed" });
  const { app, add } = t.serve();
  try {
    const b = await add("แก้เสียง");
    await until(() => now(b).status === "escalated");
    expect(t.heard).toHaveLength(2);
    expect(t.heard[1]!.text).toContain("รวม origin/main ล่าสุดเข้า branch นี้แล้ว");
    expect(now(b).reason).toBe("เคยรอ REP-1 แล้ว แต่ยังขอรออีก: ต้องใช้ voteSound.ts");
    expect(now(b).blockedBy).toEqual([]);
  } finally {
    app.stop();
  }
}, 30_000);

test("a clash is aborted and named to the agent, and a dirty worktree is not merged", async () => {
  const t = setup([
    (dir) => { writeFileSync(join(dir, "voteSound.ts"), "ของฉัน\n"); sh(dir, "git", "add", "-A"); sh(dir, "git", "commit", "-qm", "mine"); return wait("REP-1"); },
  ]);
  const a = await t.prCard("เสียงโหวต");
  const { app, add } = t.serve();
  try {
    const b = await add("แก้เสียง");
    await until(() => now(b).wait);
    const before = now(b).ws!;
    const head = sh(before.dir, "git", "rev-parse", "HEAD");
    t.mergePr(a);
    await app.sweep();
    await until(() => t.heard.length === 2);
    expect(t.heard[1]!.text).toContain("ชนกันในไฟล์:\nvoteSound.ts");
    expect(t.heard[1]!.text).toContain("รวม origin/main เข้ามาเอง");
    expect(await git.merging(before.dir)).toBe(false);
    expect(read(before.dir, "voteSound.ts")).toBe("ของฉัน\n");
    expect(sh(before.dir, "git", "rev-parse", "HEAD")).toBe(head);
    expect(now(b).ws!.from).toBe(before.from);

    const c = store.addTask(t.p, { title: "ค้าง", source: "web", team: autoTeam(), backlog: true });
    // แตกจากจุดก่อน merge และมีไฟล์ที่ยังไม่ commit
    const ws = await git.prepare(t.p, { ...c, ws: { dir: "", base: "main", from: before.from } });
    writeFileSync(join(ws.dir, "draft.txt"), "ค้าง");
    const dirty = await git.catchUp(ws, []);
    expect(dirty.text).toContain("ยังไม่ commit");
    expect(dirty.ws).toEqual(ws);
    expect(existsSync(join(ws.dir, "voteSound.ts"))).toBe(false);
    expect(read(ws.dir, "draft.txt")).toBe("ค้าง");
    // สะอาดแล้วรวมได้ เรียกซ้ำได้ผลเดิม
    sh(ws.dir, "git", "add", "-A");
    sh(ws.dir, "git", "commit", "-qm", "draft");
    const once = await git.catchUp(ws, []);
    const at = sh(ws.dir, "git", "rev-parse", "HEAD");
    expect(await git.catchUp(once.ws, [])).toEqual(once);
    expect(sh(ws.dir, "git", "rev-parse", "HEAD")).toBe(at);
    // merge ที่ค้างอยู่ไม่ถูกแตะ
    sh(ws.dir, "git", "checkout", "-q", "-b", "side", before.from!);
    sh(ws.dir, "git", "commit", "-q", "--allow-empty", "-m", "side");
    sh(ws.dir, "git", "merge", "-q", "--no-commit", "--no-ff", "main");
    expect((await git.catchUp(ws, [])).text).toContain("merge ค้างอยู่");
    expect(await git.merging(ws.dir)).toBe(true);
  } finally {
    app.stop();
  }
}, 30_000);

/** claude หนึ่งตัวใน terminal */
function cli(t: ReturnType<typeof setup>, s: ReturnType<ReturnType<typeof setup>["serve"]>) {
  t.open.cli = true;
  const base = { session_id: "cli1", cwd: t.repo };
  const linked = async () => (await s.api("/api/state")).terminals.sessions[0]?.linked;
  return {
    stop: (text: string) => s.api("/api/hook", { ...base, hook_event_name: "Stop", last_assistant_message: text, background_tasks: [] }),
    end: () => { t.open.cli = false; return s.api("/api/hook", { ...base, hook_event_name: "SessionEnd" }); },
    /** hook ที่รอรับงาน ห่อไว้ไม่ให้ await รอข้อความ */
    link: async () => {
      const message = s.api("/api/wake", base).then((r) => r.message as string);
      await s.watch();
      await until(linked);
      return { message };
    },
  };
}

test("a terminal takes other work while its card waits, then continues that card", async () => {
  const t = setup();
  const a = await t.prCard("เสียงโหวต");
  const s = t.serve(false);
  const term = cli(t, s);
  try {
    let woken = await term.link();
    const b = await s.add("แก้เสียง");
    expect(await woken.message).toContain("แก้เสียง");
    // รหัสผิดครั้งแรกส่งกลับ terminal เดิม
    woken = await term.link();
    await term.stop(wait("REP-99"));
    expect(await woken.message).toContain("ไม่พบการ์ด REP-99");
    expect(now(b)).toMatchObject({ status: "running", waitErrors: 1 });
    await term.stop(wait("REP-1"));
    await until(() => now(b).wait);
    expect(now(b)).toMatchObject({ status: "queued", session: "cli1", blockedBy: [a.id], followup: { member: "cli" } });
    expect(now(b).waitErrors).toBeUndefined();

    woken = await term.link();
    const c = await s.add("งานอื่น");
    expect(await woken.message).toContain("งานอื่น");
    expect(now(c)).toMatchObject({ status: "running", session: "cli1" });
    await term.stop(done);
    await until(() => now(c).status === "done");

    woken = await term.link();
    t.mergePr(a);
    await s.app.sweep();
    const message = await woken.message;
    expect(message).toContain("ไม่ต้องรอ REP-1 แล้ว");
    expect(message).toContain(t.key(b));
    await until(() => now(b).status === "running");
    expect(now(b)).toMatchObject({ session: "cli1" });
    expect(now(b).wait).toBeUndefined();
    expect(read(now(b).ws!.dir, "voteSound.ts")).toBe("sound\n");
    // ขอรอใบเดิมซ้ำไปรอคุณ
    await term.stop(wait("REP-1"));
    await until(() => now(b).status === "escalated");
    expect(now(b)).toMatchObject({ awaiting: "cli", reason: "เคยรอ REP-1 แล้ว แต่ยังขอรออีก: ต้องใช้ voteSound.ts" });
  } finally {
    s.app.stop();
  }
}, 30_000);

test("a terminal asking for a closed card is answered in the same session", async () => {
  const t = setup();
  const a = await t.prCard("เสียงโหวต");
  const s = t.serve(false);
  const term = cli(t, s);
  try {
    let woken = await term.link();
    const b = await s.add("แก้เสียง");
    await woken.message;
    t.mergePr(a);
    store.updateTask(a.id, { status: "closed" });
    woken = await term.link();
    await term.stop(wait("REP-1"));
    expect(await woken.message).toContain("รวม origin/main ล่าสุดเข้า branch นี้แล้ว");
    expect(now(b)).toMatchObject({ status: "running", session: "cli1", waited: [a.id] });
    expect(read(now(b).ws!.dir, "voteSound.ts")).toBe("sound\n");
  } finally {
    s.app.stop();
  }
}, 30_000);

test("a waiting card whose claude is closed is continued by the next one", async () => {
  const t = setup();
  const a = await t.prCard("เสียงโหวต");
  const s = t.serve(false);
  const term = cli(t, s);
  try {
    const woken = await term.link();
    const b = await s.add("แก้เสียง");
    await woken.message;
    const dir = now(b).ws!.dir;
    await term.stop(wait("REP-1"));
    await until(() => now(b).wait);
    await term.end();
    expect(now(b)).toMatchObject({ status: "queued", wait: { for: ["REP-1"] } });
    expect(now(b).session).toBeUndefined();
    t.mergePr(a);
    await s.app.sweep();
    const next = terminal(s.app.port, t.repo, () => {}, { sid: "cli1" });
    t.open.cli = true;
    await s.watch();
    await until(() => { s.app.tick(); return next.heard.length === 1; });
    expect(next.dirs[0]).toBe(dir);
    expect(next.heard[0]).toContain("ไม่ต้องรอ REP-1 แล้ว");
    expect(read(dir, "voteSound.ts")).toBe("sound\n");
  } finally {
    s.app.stop();
  }
}, 30_000);

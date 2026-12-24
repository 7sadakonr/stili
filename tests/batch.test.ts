import { expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as batch from "../src/batch";
import * as git from "../src/git";
import * as store from "../src/store";
import { autoTeam } from "../src/teams";
import { sandbox, sh } from "./fixtures";

setDefaultTimeout(30_000);

const SIGNED = "Co-Authored-By: Claude <noreply@anthropic.com>";
const yes = () => true;

function setup() {
  const s = sandbox();
  store.saveConfig({ batching: true });
  writeFileSync(join(s.repo, "cart.txt"), "one\n");
  sh(s.repo, "git", "add", "-A");
  sh(s.repo, "git", "commit", "-qm", "cart");
  sh(s.repo, "git", "push", "-q", "origin", "main");
  const p = store.addProject(s.repo);
  const g = (...args: string[]) => sh(s.repo, "git", ...args);
  const has = (a: string, b: string) => Bun.spawnSync(["git", "merge-base", "--is-ancestor", a, b], { cwd: s.repo }).success;
  const round = () => store.project(p.id)!.batch!;
  const tip = () => g("rev-parse", round().branch);
  return { ...s, p, g, has, round, tip };
}
const add = (p: store.Project, title: string) => store.addTask(p, { title, source: "web", team: autoTeam(), auto: true, backlog: true });
const now = (t: store.Task) => store.findTask(t.id)!;

/** ทำงานในการ์ดแล้วจบแบบเดียวกับที่ระบบจะทำ */
async function work(p: store.Project, t: store.Task, files: Record<string, string>, extra: Partial<store.Task> = {}) {
  const ws = await git.prepare(p, now(t));
  for (const [f, text] of Object.entries(files)) writeFileSync(join(ws.dir, f), text);
  return store.updateTask(t.id, { ws, ...extra, ...(await batch.settleCard(p, now(t), ws, t.title, `ทำ ${t.title}`)) });
}
/** รวมแล้วบันทึกผลแบบที่ผู้เรียกต้องทำ */
async function join1(p: store.Project, t: store.Task) {
  const out = await batch.integrate(p, now(t), yes);
  if (out.kind !== "batched") throw new Error(JSON.stringify(out));
  store.updateTask(t.id, { status: "pr", ws: out.ws, handoff: undefined, batched: { id: store.project(p.id)!.batch!.id, commit: out.commit } });
  return out;
}

test("two cards join the batch branch in turn, main and the remote stay put, and joining again changes nothing", async () => {
  const s = setup();
  const main = s.g("rev-parse", "main");
  const a = await work(s.p, add(s.p, "A"), { "a.txt": "a\n" });
  const b = await work(s.p, add(s.p, "B"), { "b.txt": "b\n" }, { checks: ["test -f a.txt && test -f b.txt"] });
  expect(a.handoff).toEqual({ title: "A", body: "ทำ A" });
  expect(batch.pending(a)).toBe(true);
  const first = await join1(s.p, a);
  const mid = s.tip();
  const second = await join1(s.p, b);
  expect(s.g("show", `${s.round().branch}:a.txt`)).toBe("a");
  expect(s.g("show", `${s.round().branch}:b.txt`)).toBe("b");
  expect(second.ws.from).toBe(mid);
  expect(second.commit).toBe(s.g("rev-parse", b.ws!.branch!));
  expect(s.has(mid, s.tip())).toBe(true);

  const end = s.tip();
  expect((await batch.integrate(s.p, now(a), yes))).toMatchObject({ kind: "batched", commit: first.commit });
  expect((await batch.integrate(s.p, now(b), yes))).toMatchObject({ kind: "batched", commit: second.commit });
  expect(s.tip()).toBe(end);
  expect(s.g("rev-parse", b.ws!.branch!)).toBe(second.commit);
  // worktree ของรอบไม่ถือ branch ไว้
  const dir = batch.batchDir(s.p, s.round());
  expect(sh(dir, "git", "branch", "--show-current")).toBe("");
  expect(sh(dir, "git", "rev-parse", "HEAD")).toBe(end);
  expect(s.g("rev-parse", "main")).toBe(main);
  expect(sh(s.remote, "git", "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
}, 30_000);

test("a clash goes back to the card, the batch branch does not move, and the fixed card joins", async () => {
  const s = setup();
  const a = await work(s.p, add(s.p, "A"), { "cart.txt": "A\n" });
  const b = await work(s.p, add(s.p, "B"), { "cart.txt": "B\n" });
  await join1(s.p, a);
  const tip = s.tip();
  const out = await batch.integrate(s.p, b, yes);
  if (out.kind !== "fix") throw new Error(out.kind);
  expect([out.base, out.ws.from]).toEqual([tip, tip]);
  expect(out.text).toContain("cart.txt");
  expect(out.text).toContain("ห้าม abort merge");
  expect(readFileSync(join(b.ws!.dir, "cart.txt"), "utf8")).toContain("<<<<<<<");
  expect(s.tip()).toBe(tip);

  // server ตายก่อนส่งงานแก้: การ์ดยังรอรวม จึงเริ่มใหม่ได้ผลเดิม
  expect((await batch.integrate(s.p, b, yes)).kind).toBe("fix");
  // agent กำลังแก้อยู่ ห้ามแตะ
  store.updateTask(b.id, { status: "running", ws: out.ws });
  expect((await batch.integrate(s.p, now(b), yes)).kind).toBe("same");
  expect(await git.merging(b.ws!.dir)).toBe(true);
  expect((await git.prepare(s.p, now(b))).from).toBe(tip);
  expect(await git.merging(b.ws!.dir)).toBe(true);

  await work(s.p, b, { "cart.txt": "A and B\n" });
  await join1(s.p, b);
  expect(s.g("show", `${s.round().branch}:cart.txt`)).toBe("A and B");
}, 30_000);

test("a failing check keeps the card out, and only checks that can judge it are run", async () => {
  const s = setup();
  await join1(s.p, await work(s.p, add(s.p, "A"), { "a.txt": "a\n" }));
  const tip = s.tip();
  const b = await work(s.p, add(s.p, "B"), { "b.txt": "b\n" }, {
    setup: "echo x >> setup.log", checks: ["false", "git push origin main --force", "echo x >> check.log"],
    baseline: ["false"], plan: { stories: [], checks: ["echo x >> check.log", "test ! -f a.txt"] },
  });
  const out = await batch.integrate(s.p, b, yes);
  if (out.kind !== "fix") throw new Error(out.kind);
  expect(out.text).toContain("test ! -f a.txt");
  expect(out.ws.from).toBe(tip);
  expect(s.tip()).toBe(tip);
  const log = (f: string) => readFileSync(join(b.ws!.dir, f), "utf8");
  expect([log("setup.log"), log("check.log")]).toEqual(["x\n", "x\n"]);
}, 30_000);

test("a card taken back by the user while checks run does not join", async () => {
  const s = setup();
  const a = await work(s.p, add(s.p, "A"), { "a.txt": "a\n" });
  expect((await batch.integrate(s.p, a, () => false)).kind).toBe("same");
  expect(s.tip()).toBe(s.g("rev-parse", "main"));
  expect((await batch.integrate(s.p, a, yes)).kind).toBe("batched");
}, 30_000);

test("prepare starts new work from the batch branch and brings a clean worktree up to date", async () => {
  const s = setup();
  const old = await work(s.p, add(s.p, "เก่า"), { "old.txt": "old\n" });
  const dirty = await work(s.p, add(s.p, "ค้าง"), { "dirty.txt": "1\n" });
  const from = old.ws!.from!;
  await join1(s.p, await work(s.p, add(s.p, "A"), { "a.txt": "a\n" }));

  const fresh = await git.prepare(s.p, add(s.p, "ใหม่"));
  expect([fresh.base, fresh.from]).toEqual(["main", s.tip()]);
  expect(existsSync(join(fresh.dir, "a.txt"))).toBe(true);

  const next = await git.prepare(s.p, old);
  expect(next.from).toBe(s.tip());
  expect(["a.txt", "old.txt"].every((f) => existsSync(join(next.dir, f)))).toBe(true);

  writeFileSync(join(dirty.ws!.dir, "dirty.txt"), "2\n");
  const head = sh(dirty.ws!.dir, "git", "rev-parse", "HEAD");
  expect((await git.prepare(s.p, dirty)).from).toBe(from);
  expect(sh(dirty.ws!.dir, "git", "rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(dirty.ws!.dir, "dirty.txt"), "utf8")).toBe("2\n");

  // ปิดการรวม: แตกจาก branch หลักเหมือนเดิม แม้ผู้เรียกถือ project ตัวเก่า
  store.setBatching(s.p.id, false);
  expect((await git.prepare(s.p, add(s.p, "แยก"))).from).toBe(s.g("rev-parse", "main"));
}, 30_000);

test("prepare aborts a clashing merge and keeps the old starting point", async () => {
  const s = setup();
  const b = await work(s.p, add(s.p, "B"), { "cart.txt": "B\n" });
  await join1(s.p, await work(s.p, add(s.p, "A"), { "cart.txt": "A\n" }));
  const head = s.g("rev-parse", b.ws!.branch!);
  expect((await git.prepare(s.p, b)).from).toBe(b.ws!.from!);
  expect(await git.merging(b.ws!.dir)).toBe(false);
  expect(sh(b.ws!.dir, "git", "status", "--porcelain")).toBe("");
  expect(s.g("rev-parse", b.ws!.branch!)).toBe(head);
  expect(readFileSync(join(b.ws!.dir, "cart.txt"), "utf8")).toBe("B\n");
}, 30_000);

test("without a remote the batch branch starts from the local base", async () => {
  const s = setup();
  s.g("remote", "remove", "origin");
  sh(s.repo, "git", "commit", "-q", "--allow-empty", "-m", "ในเครื่อง");
  const a = await work(s.p, add(s.p, "A"), { "a.txt": "a\n" });
  const b = await work(s.p, add(s.p, "B"), { "b.txt": "b\n" });
  await join1(s.p, a);
  await join1(s.p, b);
  expect(s.has("main", s.tip())).toBe(true);
  expect(s.g("show", `${s.round().branch}:a.txt`)).toBe("a");
  expect(s.g("show", `${s.round().branch}:b.txt`)).toBe("b");
}, 30_000);

test("a round survives a restart at any point", async () => {
  const s = setup();
  // บันทึกแล้วแต่ยังไม่ได้สร้าง branch
  store.setBatch(s.p.id, { id: "r1", branch: "stili/batch-r1", base: "main" });
  expect((await batch.openRound(s.p)).id).toBe("r1");
  expect(await batch.openRound(s.p)).toEqual(s.round());
  const dir = batch.batchDir(s.p, s.round());
  const a = await work(s.p, add(s.p, "A"), { "a.txt": "a\n", "cart.txt": "A\n" });
  await join1(s.p, a);
  const tip = s.tip();

  // ตายกลาง merge ใน worktree ของรอบ
  const b = await work(s.p, add(s.p, "B"), { "b.txt": "b\n" });
  s.g("checkout", "-q", "-b", "other", "main");
  writeFileSync(join(s.repo, "cart.txt"), "other\n");
  s.g("commit", "-qam", "other");
  s.g("checkout", "-q", "main");
  Bun.spawnSync(["git", "merge", "other"], { cwd: dir });
  expect(await git.merging(dir)).toBe(true);
  await join1(s.p, b);
  expect(s.has(tip, s.tip())).toBe(true);
  expect(s.has("other", s.tip())).toBe(false);

  // โฟลเดอร์หาย หรือเหลือแต่โฟลเดอร์ที่ไม่ใช่ worktree
  rmSync(dir, { recursive: true });
  await batch.openRound(s.p);
  rmSync(join(dir, ".git"));
  await batch.openRound(s.p);
  expect(sh(dir, "git", "rev-parse", "HEAD")).toBe(s.tip());
  expect(s.g("branch", "--show-current")).toBe("main");
  // worktree ของการ์ดหาย
  rmSync(a.ws!.dir, { recursive: true });
  expect((await batch.integrate(s.p, now(a), yes)).kind).toBe("batched");
  // branch หายหลัง push ไปแล้ว
  const pushed = s.tip();
  store.setBatch(s.p.id, { ...s.round(), pushed });
  rmSync(dir, { recursive: true });
  s.g("update-ref", "-d", `refs/heads/${s.round().branch}`);
  await batch.openRound(s.p);
  expect(s.tip()).toBe(pushed);
}, 30_000);

test("code from a rejected round is not carried into the next one, unless main has it", async () => {
  const s = setup();
  const a = await work(s.p, add(s.p, "A"), { "a.txt": "a\n" });
  const { commit } = await join1(s.p, a);
  const b = await work(s.p, add(s.p, "B"), { "b.txt": "b\n" });
  store.addRejected(s.p.id, [...Array.from({ length: 60 }, (_, i) => ({ task: `x${i}`, commit: "0".repeat(40) })), { task: a.id, commit }]);
  expect(store.project(s.p.id)!.rejected).toHaveLength(50);
  store.setBatch(s.p.id);
  expect(store.project(s.p.id)!.batch).toBeUndefined();

  const out = await batch.integrate(s.p, b, yes);
  if (out.kind !== "blocked") throw new Error(out.kind);
  expect(out.reason).toContain(store.taskKey(s.p, a));
  expect(s.tip()).toBe(s.g("rev-parse", "main"));
  // เจ้าของโค้ดเองรวมใหม่ได้ แล้วใบที่ต่อจากมันก็รวมได้
  store.updateTask(a.id, { status: "done", handoff: { title: "A", body: "" } });
  await join1(s.p, a);
  expect((await batch.integrate(s.p, b, yes)).kind).toBe("batched");
}, 30_000);

test("a card from another base is blocked", async () => {
  const s = setup();
  await batch.openRound(s.p);
  const a = await work(s.p, add(s.p, "A"), { "a.txt": "a\n" });
  s.g("branch", "dev");
  const out = await batch.integrate(s.p, { ...a, ws: { ...a.ws!, base: "dev" } }, yes);
  expect(out.kind).toBe("blocked");
}, 30_000);

test("settleCard tells new work, nothing new, and already joined apart", async () => {
  const s = setup();
  const idle = await work(s.p, add(s.p, "ถาม"), {});
  expect(idle).toMatchObject({ status: "done", unchanged: true });
  expect(idle.handoff).toBeUndefined();
  const a = await work(s.p, add(s.p, "A"), { "a.txt": "a\n" });
  await join1(s.p, a);
  // แตกจาก branch รวมแล้วไม่แก้อะไร
  expect(await work(s.p, add(s.p, "ถามอีก"), {})).toMatchObject({ status: "done", unchanged: true });
  // คุยต่อโดยไม่แก้ แล้วคุยต่อโดยแก้
  expect((await work(s.p, a, {})).status).toBe("pr");
  const more = await work(s.p, a, { "a.txt": "a2\n" });
  expect(more).toMatchObject({ status: "done", unchanged: false, handoff: { title: "A" }, batched: { id: s.round().id } });
  await join1(s.p, a);
  expect(s.g("show", `${s.round().branch}:a.txt`)).toBe("a2");
}, 30_000);

test("commits already in the batch branch or the local base are never rewritten", async () => {
  const s = setup();
  const { branch } = await batch.openRound(s.p);
  const a = add(s.p, "A");
  const ws = await git.prepare(s.p, a);
  // ลายเซ็นที่อยู่ใน branch รวมและใน main ในเครื่องที่ยังไม่ push
  sh(ws.dir, "git", "commit", "-q", "--allow-empty", "-m", "ในรอบ", "-m", SIGNED);
  const inBatch = sh(ws.dir, "git", "rev-parse", "HEAD");
  s.g("update-ref", `refs/heads/${branch}`, inBatch);
  s.g("commit", "-q", "--allow-empty", "-m", "ในเครื่อง", "-m", SIGNED);
  const local = s.g("rev-parse", "main");
  sh(ws.dir, "git", "merge", "-q", "--no-edit", "main");
  sh(ws.dir, "git", "commit", "-q", "--allow-empty", "-m", "ของการ์ด", "-m", SIGNED);
  await git.commit(ws, "A", "A");
  expect(s.has(inBatch, ws.branch!) && s.has(local, ws.branch!)).toBe(true);
  expect(sh(ws.dir, "git", "log", "-1", "--format=%B")).toBe("ของการ์ด");
}, 30_000);

test("satisfied and pending", () => {
  const s = setup();
  const base = add(s.p, "A");
  const ok = (patch: Partial<store.Task>) => batch.satisfied(s.p, { ...base, ...patch });
  const inRound = { batched: { id: "r1", commit: "c" } };
  // ไม่มีรอบเปิดอยู่
  expect([ok({}), ok({ status: "closed" }), ok({ status: "pr", ...inRound }), ok({ status: "done", unchanged: true })]).toEqual([false, true, false, true]);
  store.setBatch(s.p.id, { id: "r1", branch: "stili/batch-r1", base: "main" });
  expect([
    ok({ status: "pr", ...inRound }), ok({ status: "running", ...inRound }), ok({ status: "pr", batched: { id: "r0", commit: "c" } }),
    ok({ status: "pr" }), ok({ status: "done" }), ok({ status: "running", unchanged: true }), ok({ status: "closed" }),
  ]).toEqual([true, true, false, false, false, false, true]);
  store.setBatching(s.p.id, false);
  expect([ok({ status: "pr", ...inRound }), ok({ status: "done", unchanged: true }), ok({ status: "closed" })]).toEqual([false, false, true]);
  expect([store.batching(s.p), store.batching({ ...s.p, git: false }), store.batching({ ...s.p, batching: false })]).toEqual([true, false, false]);

  const ready: store.Task = { ...base, status: "done", handoff: { title: "A", body: "" }, ws: { dir: "x", branch: "stili/x" } };
  expect(batch.pending(ready)).toBe(true);
  for (const patch of [{ manual: true }, { status: "pr" }, { handoff: undefined }, { place: "folder" }, { ws: { dir: "x" } }] as Partial<store.Task>[])
    expect(batch.pending({ ...ready, ...patch })).toBe(false);
});

test("the server gathers finished cards, opens one PR and closes the round when it is merged", async () => {
  const s = setup();
  const { createServer } = await import("../src/server");
  const opened: string[] = [];
  let state: "open" | "merged" = "open";
  store.setAutoPick(s.p.id, false);
  const a = await work(s.p, add(s.p, "A"), { "a.txt": "a\n" });
  const b = await work(s.p, add(s.p, "B"), { "b.txt": "b\n" });
  const app = createServer({ port: 0, token: "t", list: async () => [], sweepMs: 200, deps: {
    openBatchPr: async (_dir, round, title) => (opened.push(`${round.branch} ${title}`), "https://example.com/pull/9"),
    merged: async () => state,
  } });
  try {
    for (let i = 0; i < 300 && !store.project(s.p.id)!.batch?.prUrl; i++) await Bun.sleep(30);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain("รวม 2 งาน");
    expect([now(a).status, now(b).status]).toEqual(["pr", "pr"]);
    expect(batch.satisfied(s.p, now(a))).toBe(true);
    expect(sh(s.remote, "git", "for-each-ref", "--format=%(refname)")).toContain("refs/heads/stili/batch-");
    state = "merged";
    for (let i = 0; i < 300 && store.project(s.p.id)!.batch; i++) await Bun.sleep(30);
    expect([now(a).status, now(b).status]).toEqual(["closed", "closed"]);
  } finally {
    app.stop();
  }
}, 30_000);

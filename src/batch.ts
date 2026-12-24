// branch รวมของรอบ: การ์ดที่ผ่านตรวจเข้า branch เดียวทีละใบ แล้วจบด้วย PR เดียว
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as git from "./git";
import * as store from "./store";
import type { Batch, Project, Task, Workspace } from "./store";
import * as sync from "./sync";

export type Outcome =
  /** ยังไม่ได้รวม ลองใหม่รอบหน้าได้ */
  | { kind: "same" }
  | { kind: "batched"; ws: Workspace; commit: string }
  | { kind: "fix"; ws: Workspace; base: string; text: string }
  | { kind: "blocked"; reason: string };

const live = (p: Project) => store.project(p.id) ?? p;
const ref = (b: Batch) => `refs/heads/${b.branch}`;

/** การ์ดที่รอใบนี้อยู่เริ่มได้หรือยัง */
export function satisfied(p: Project, t: Task): boolean {
  if (t.status === "closed") return true;
  const now = live(p);
  if (!store.batching(now)) return false;
  return (!!now.batch && t.batched?.id === now.batch.id) || (t.status === "done" && !!t.unchanged);
}

/** รอเข้า branch รวม */
export const pending = (t: Task) => t.place === "worktree" && t.status === "done" && !!t.handoff && !t.manual && !!t.ws?.branch;

export const batchDir = (p: Project, b: Batch) => join(store.stiliDir(p), "worktrees", `batch-${b.id}`);

/** worktree ของรอบ อยู่แบบ detached ที่ยอด branch รวมเสมอ ของค้างจาก server ที่ตายกลางทางถูกทิ้ง */
async function settle(p: Project, b: Batch): Promise<string> {
  const dir = batchDir(p, b);
  // โฟลเดอร์ที่สร้างไม่เสร็จ git จะมองว่าเป็น repo หลัก ห้ามสั่ง checkout ในนั้น
  const own = existsSync(dir) && (await git.run(dir, ["git", "rev-parse", "--show-toplevel"]).catch(() => "")) === realpathSync(dir);
  if (own) {
    try {
      if (await git.merging(dir)) await git.run(dir, ["git", "merge", "--abort"]);
      await git.run(dir, ["git", "checkout", "-q", "--force", "--detach", ref(b)]);
      await git.run(dir, ["git", "clean", "-fdq"]);
      return dir;
    } catch { /* ใช้ต่อไม่ได้ สร้างใหม่ */ }
  }
  // ลบโฟลเดอร์ก่อน git ไม่ยอม remove worktree ที่ไฟล์ .git หายไป
  rmSync(dir, { recursive: true, force: true });
  await git.run(p.path, ["git", "worktree", "remove", "--force", dir]).catch(() => {});
  await git.run(p.path, ["git", "worktree", "add", "--detach", dir, ref(b)]);
  await git.copyEnv(p.path, dir);
  return dir;
}

/** เปิดรอบ หรือใช้รอบที่เปิดอยู่ เรียกซ้ำได้ base ใช้เฉพาะตอนเปิดใหม่ */
export async function openRound(p: Project, base?: string): Promise<Batch> {
  if (!live(p).batch) {
    base ??= await git.baseBranch(p.path);
    if (!base) throw new Error("หา branch หลักไม่เจอ (HEAD แบบ detached)");
    const id = store.newId();
    // บันทึกก่อนสร้าง ถ้า server ตายตรงนี้รอบหน้าสร้างต่อได้ ระหว่างหา base อาจมีคนเปิดไปแล้ว
    if (!live(p).batch) store.setBatch(p.id, { id, branch: `stili/batch-${id}`, base });
  }
  const batch = live(p).batch!;
  if (!(await git.rev(p.path, ref(batch)))) {
    // branch หายหลัง push ไปแล้ว ต่อจากที่ push ไม่อย่างนั้นต้อง force-push
    const start = (batch.pushed && (await git.rev(p.path, batch.pushed))) || (await git.fetchBase(p.path, batch.base));
    await git.run(p.path, ["git", "branch", "--no-track", batch.branch, start]);
  }
  await settle(p, batch);
  return batch;
}

/** โค้ดของการ์ดอื่นจากรอบที่ PR ถูกปิด ซึ่งไม่ได้เข้า branch หลักหรือรอบนี้ */
async function leftover(p: Project, t: Task, batch: Batch, dir: string, tip: string): Promise<string | null> {
  for (const r of live(p).rejected ?? []) {
    if (r.task === t.id || !(await git.ancestor(dir, r.commit, "HEAD"))) continue;
    const kept = await Promise.all([tip, batch.base, `origin/${batch.base}`].map((x) => git.ancestor(dir, r.commit, x)));
    if (kept.some(Boolean)) continue;
    const other = store.tasks(p).find((x) => x.id === r.task);
    return `มีโค้ดจากรอบที่ PR ถูกปิดติดมา (${other ? `${store.taskKey(p, other)} ${other.title}` : r.commit.slice(0, 8)}) จึงไม่รวมให้`;
  }
  return null;
}

/** รวมการ์ดหนึ่งใบเข้า branch รวม เรียกทีละใบต่อโปรเจกต์ ไม่แก้สถานะของการ์ด */
export async function integrate(p: Project, t: Task, still: () => boolean): Promise<Outcome> {
  const same = { kind: "same" } as const;
  const batch = await openRound(p, t.ws?.base);
  const ws = await git.worktree(p, t);
  const { dir, branch, base } = ws;
  if (base !== batch.base) return { kind: "blocked", reason: `การ์ดนี้แตกจาก ${base} แต่รอบนี้รวมเข้า ${batch.base}` };
  if (await git.merging(dir)) {
    if (!pending(store.findTask(t.id) ?? t)) return same;
    await git.run(dir, ["git", "merge", "--abort"]);
  }
  const head = () => git.run(dir, ["git", "rev-parse", "HEAD"]);
  const tip = await git.run(p.path, ["git", "rev-parse", "--verify", ref(batch)]);
  if (await git.ancestor(dir, "HEAD", tip)) return { kind: "batched", ws, commit: await head() };
  const reason = await leftover(p, t, batch, dir, tip);
  if (reason) return { kind: "blocked", reason };

  const next = { ...ws, from: tip };
  const fix = (text: string): Outcome => ({ kind: "fix", ws: next, base: tip, text });
  if (!(await git.ancestor(dir, tip, "HEAD"))) {
    const clash = await sync.merge(dir, tip, `รวมงานที่เสร็จแล้วเข้า ${branch}`);
    if (clash) return fix(`การ์ดอื่นเสร็จและเข้า branch รวม ${batch.branch} ก่อน stili รวมเข้า branch นี้แล้วชนกันในไฟล์:\n${clash}\n${sync.RESOLVE}`);
  }
  const commit = await head();
  const bad = await sync.failing(t, dir, [...new Set([...(t.checks ?? []), ...(t.plan?.checks ?? [])])]);
  if (bad) return fix(`รวมกับงานที่เสร็จแล้วใน ${batch.branch} ได้ไม่ชน แต่คำสั่งตรวจ \`${bad.command}\` ไม่ผ่าน แก้ให้ผ่าน ${sync.KEEP} ให้มีงานย่อยเดียว:\n${bad.output}`);
  // ระหว่างตรวจ ผู้ใช้อาจสั่งงานการ์ดนี้ จบรอบ หรือมี commit ใหม่ที่ยังไม่ได้ตรวจ
  if (!still() || live(p).batch?.id !== batch.id || (await head()) !== commit) return same;
  const title = git.unsigned(t.handoff?.title ?? t.title).split("\n")[0];
  return (await advance(p, batch, tip, commit, `รวม ${store.taskKey(p, t)} ${title}`)) ? { kind: "batched", ws: next, commit } : same;
}

/** merge ใน worktree ของรอบแล้วค่อยขยับ branch รวม คืน false ถ้ายอดไม่ใช่ตัวที่ตรวจไว้ */
async function advance(p: Project, batch: Batch, tip: string, commit: string, message: string): Promise<boolean> {
  const dir = await settle(p, batch);
  if ((await git.run(dir, ["git", "rev-parse", "HEAD"])) !== tip) return false;
  await git.run(dir, ["git", "merge", "--no-ff", "-m", message, commit]);
  await git.run(dir, ["git", "update-ref", ref(batch), await git.run(dir, ["git", "rev-parse", "HEAD"]), tip]);
  return true;
}

/** การ์ดจบงาน: commit แล้วคืน patch ว่ารอรวม รวมไปแล้ว หรือไม่มีอะไรต้องรวม */
export async function settleCard(p: Project, t: Task, ws: Workspace, title: string, body: string): Promise<Partial<Task>> {
  await git.commit(ws, title, body);
  const batch = live(p).batch;
  // ws.from ขยับตามยอดที่รวมเข้ามา จึงต้องเทียบกับ branch จริง
  const known = [`refs/heads/${ws.base}`, `refs/remotes/origin/${ws.base}`, ...(batch ? [ref(batch)] : [])];
  const old = (await Promise.all(known.map((r) => git.ancestor(ws.dir, "HEAD", r)))).some(Boolean);
  if (!old) return { status: "done", handoff: { title, body }, unchanged: false };
  if (batch && t.batched?.id === batch.id) return { status: "pr" };
  return { status: "done", unchanged: true, handoff: undefined, reason: "ไม่มีอะไรต้อง merge อ่านคำตอบแล้วกดปิดงาน" };
}

/** การ์ดที่เข้ารอบนี้แล้ว */
export const joined = (p: Project, b: Batch) => store.tasks(p).filter((t) => t.batched?.id === b.id);

/** สิ่งที่ stili ตัดสินใจแทนระหว่างไม่มีคนเฝ้า ผู้รีวิวต้องเห็น */
export const decisions = (t: Task) => {
  const retried = t.decided?.length
    ? `\n\n### ติดแล้วลองใหม่เอง ${t.decided.length} ครั้ง\n${t.decided.map((d) => `- ${d}`).join("\n")}` : "";
  const loops = t.loops ?? [];
  if (loops.length <= 1 && loops.every((l) => l.pass)) return retried;
  const rounds = loops.map((l, i) => `- รอบ ${i + 1}: ${l.pass ? "ผ่าน" : "ยังขาด"} ${l.reason.replace(/\s+/g, " ")}`.slice(0, 300));
  return `${retried}\n\n### รอบที่ทำจนถึงเป้าหมาย\n${rounds.join("\n")}`;
};

function describe(p: Project, b: Batch): { title: string; body: string } {
  const cards = joined(p, b);
  const title = cards.length === 1 ? cards[0]!.title : `รวม ${cards.length} งาน: ${cards.map((t) => store.taskKey(p, t)).join(", ")}`;
  const body = cards.map((t) => [
    `## ${store.taskKey(p, t)} ${t.title}`,
    t.handoff?.body ?? t.summary?.result ?? "",
    ...(t.results ?? []).map((r) => `- ${r}`),
  ].join("\n") + decisions(t)).join("\n\n");
  return { title: git.unsigned(title).split("\n")[0]!.slice(0, 200), body: git.unsigned(`${body}\n\nย้อนได้ด้วยการ revert PR นี้`) };
}

export type OpenBatchPr = (dir: string, b: Batch, title: string, body: string) => Promise<string>;
export const openBatchPr: OpenBatchPr = async (dir, b, title, body) => {
  if (!b.prUrl) return git.run(dir, ["gh", "pr", "create", "--base", b.base, "--head", b.branch, "--title", title, "--body", body]);
  // การ์ดใหม่เข้ามาใน PR เดิม หัวข้อและเนื้อต้องตามให้ทัน
  await git.run(dir, ["gh", "pr", "edit", b.prUrl, "--title", title, "--body", body]);
  return b.prUrl;
};

/** push branch รวมแล้วเปิด PR ใบเดียว เรียกซ้ำได้ ไม่ force-push และไม่เปิดซ้ำ */
export async function publish(p: Project, open: OpenBatchPr = openBatchPr): Promise<void> {
  const b = live(p).batch;
  if (!b || !joined(p, b).length) throw new Error("ยังไม่มีการ์ดที่รวมแล้ว");
  if (!(await git.hasRemote(p.path))) return;
  const tip = await git.rev(p.path, ref(b));
  if (b.pushed !== tip) await git.run(p.path, ["git", "push", "-u", "origin", b.branch]);
  const { title, body } = describe(p, b);
  const prUrl = await open(p.path, b, title, body);
  const now = live(p).batch;
  if (now?.id === b.id) store.setBatch(p.id, { ...now, prUrl, pushed: tip, error: undefined, fails: undefined, retryAt: undefined });
}

/** PR รวมถูก merge หรือปิด: ย้ายการ์ดตามผลแล้วจบรอบ */
export async function close(p: Project, state: "merged" | "closed"): Promise<void> {
  const b = live(p).batch;
  if (!b) return;
  const cards = joined(p, b);
  if (state === "closed") {
    store.addRejected(p.id, cards.map((t) => ({ task: t.id, commit: t.batched!.commit })));
    for (const t of cards) store.updateTask(t.id, { status: "stopped", reason: "PR รวมถูกปิดโดยไม่ merge", batched: undefined, handoff: undefined });
  } else {
    for (const t of cards) {
      // ใบที่เข้ามาหลัง push ครั้งสุดท้ายไม่ได้อยู่ใน PR ที่ merge ให้รอรวมรอบใหม่
      if (b.pushed && (await git.ancestor(p.path, t.batched!.commit, b.pushed))) store.updateTask(t.id, { status: "closed", reason: undefined, handoff: undefined });
      else store.updateTask(t.id, { status: "done", batched: undefined, handoff: t.handoff ?? { title: t.title, body: t.summary?.result ?? t.title } });
    }
  }
  store.setBatch(p.id, undefined);
}

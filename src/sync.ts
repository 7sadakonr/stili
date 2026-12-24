// ดูแล PR ที่เปิดค้าง: เมื่อ main ขยับ รวมเข้า branch ของการ์ด ตรวจ แล้ว push และบอกว่า PR ไหนชนกัน
import * as git from "./git";
import { blockedCommand } from "./guard";
import { runShell } from "./runner";
import type { Project, Task, Workspace } from "./store";

export interface PrInfo { order: number; clash: { key: string; files: string[] }[] }
export type Outcome =
  | { kind: "same" }
  | { kind: "pushed"; ws: Workspace; base: string }
  | { kind: "fix"; ws: Workspace; base: string; text: string };

/** รวม ref เข้า HEAD ถ้าชนคืนรายชื่อไฟล์ และปล่อย conflict ไว้ให้ agent แก้ */
export async function merge(dir: string, ref: string, message: string): Promise<string | null> {
  try {
    await git.run(dir, ["git", "merge", "--no-ff", "-m", message, ref]);
    return null;
  } catch (e) {
    const files = await git.run(dir, ["git", "diff", "--name-only", "--diff-filter=U"]);
    if (!files) throw e;
    return files;
  }
}

export const KEEP = "ของที่เข้ามาถูกรีวิวและ merge แล้ว ต้องคงไว้ ปรับงานของการ์ดนี้ให้เข้ากับมันโดยยังได้ตามเจตนาของการ์ด ข้อความหรือโค้ดเป๊ะ ๆ ในคำสั่งหรือเกณฑ์เดิมที่เขียนก่อนของใหม่เข้ามาถือว่าล้าสมัย เขียนเกณฑ์ผ่านใหม่ให้ตรงกับผลหลังรวม";
export const RESOLVE = `${KEEP}\nอ่าน git log ของฝั่งที่เข้ามาเพื่อเข้าใจเจตนา ห้าม abort merge, rebase หรือ force-push ไม่ต้อง commit ให้มีงานย่อยเดียว`;

/** รัน setup แล้วคำสั่งตรวจใน worktree ของการ์ด คืนตัวแรกที่ไม่ผ่าน */
export async function failing(t: Task, dir: string, checks: string[]): Promise<{ command: string; output: string } | null> {
  for (const command of [t.setup, ...checks.filter((c) => !t.baseline?.includes(c))]) {
    if (!command || blockedCommand(command, { root: dir, place: "worktree" })) continue;
    const r = await runShell(command, dir, `sync-${t.id}`);
    if (!r.ok && command !== t.setup) return { command, output: r.output };
  }
  return null;
}

/** เรียกเฉพาะการ์ดที่มี PR เปิดอยู่และไม่มีใครทำอยู่ base ต้อง fetch มาแล้ว */
export async function update(p: Project, t: Task, still: () => boolean): Promise<Outcome> {
  const same = { kind: "same" } as const;
  // worktree ที่มี merge ค้างจากรอบก่อนรอคนจัดการ ไม่ abort ทิ้ง
  const ws = await git.prepare(p, t);
  const { dir, branch, base } = ws;
  if (!branch || !base || (await git.merging(dir))) return same;
  // ไม่มี branch บน remote แล้ว ไม่สร้างขึ้นใหม่
  if (!(await git.run(dir, ["git", "fetch", "origin", branch]).then(() => true, () => false))) return same;
  const tip = await git.run(dir, ["git", "rev-parse", "--verify", `origin/${base}`]);
  const fix = (text: string): Outcome => ({ kind: "fix", ws: { ...ws, from: tip }, base: tip, text });

  // มีคน push เพิ่มเข้า branch ของ PR
  if (!(await git.ancestor(dir, `origin/${branch}`, "HEAD"))) {
    const clash = await merge(dir, `origin/${branch}`, `รวมงานที่ push เพิ่มเข้า ${branch}`);
    if (clash) return { kind: "fix", ws, base: tip, text: `มีคน push เพิ่มเข้า PR นี้ และชนกับงานในเครื่อง ในไฟล์:\n${clash}\n${RESOLVE}` };
  }
  if (!(await git.ancestor(dir, tip, "HEAD"))) {
    const clash = await merge(dir, tip, `รวม ${base} ล่าสุดเข้า ${branch}`);
    if (clash) return fix(`${base} ขยับหลังเปิด PR stili รวม origin/${base} เข้า branch นี้แล้วชนกันในไฟล์:\n${clash}\n${RESOLVE}`);
  }
  if ((await git.run(dir, ["git", "rev-parse", "HEAD"])) === (await git.run(dir, ["git", "rev-parse", `origin/${branch}`]))) return same;

  const bad = await failing(t, dir, t.checks ?? []);
  if (bad) return fix(`${base} ขยับหลังเปิด PR รวมได้ไม่ชน แต่คำสั่งตรวจ \`${bad.command}\` ไม่ผ่าน แก้ให้ผ่าน ${KEEP} ให้มีงานย่อยเดียว:\n${bad.output}`);
  // ระหว่างตรวจ ผู้ใช้อาจสั่งงานการ์ดนี้แล้ว
  if (!still()) return same;
  await git.run(dir, ["git", "push", "origin", branch]);
  return { kind: "pushed", ws: { ...ws, from: tip }, base: tip };
}

/** ไฟล์ที่ชนกันถ้า merge สอง branch นี้ */
async function conflicts(dir: string, a: string, b: string): Promise<string[]> {
  const p = Bun.spawn(["git", "merge-tree", "--write-tree", "--name-only", "--no-messages", a, b], { cwd: dir, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  // 1 คือชน ค่าอื่นที่ไม่ใช่ 0 คือเทียบไม่ได้
  return (await p.exited) === 1 ? out.trim().split("\n").slice(1).filter(Boolean) : [];
}

/** ลำดับที่ควร merge: ชนกับคนอื่นน้อยก่อน แล้วใบที่เก่ากว่า */
export async function order(p: Project, list: (Task & { key: string })[]): Promise<Map<string, PrInfo>> {
  const clash = new Map(list.map((t) => [t.id, [] as PrInfo["clash"]]));
  for (const [i, a] of list.entries())
    for (const b of list.slice(i + 1)) {
      const files = await conflicts(p.path, a.ws!.branch!, b.ws!.branch!);
      if (!files.length) continue;
      clash.get(a.id)!.push({ key: b.key, files });
      clash.get(b.id)!.push({ key: a.key, files });
    }
  const sorted = [...list].sort((a, b) => clash.get(a.id)!.length - clash.get(b.id)!.length || a.createdAt - b.createdAt);
  return new Map(sorted.map((t, i) => [t.id, { order: i + 1, clash: clash.get(t.id)! }]));
}

/** ไฟล์ที่การ์ดแก้ รวมที่ยังไม่ commit */
async function changed(ws: Workspace): Promise<string[]> {
  const lines = async (cmd: string[]) => (await git.run(ws.dir, cmd).catch(() => "")).split("\n").filter(Boolean);
  return [...new Set([
    ...(await lines(["git", "diff", "--name-only", ws.from!])),
    ...(await lines(["git", "ls-files", "--others", "--exclude-standard"])),
  ])];
}

/** บอก agent ว่าการ์ดอื่นกำลังแก้อะไร */
export async function nearby(t: Task, others: (Task & { key: string })[]): Promise<string> {
  const rows: string[] = [];
  for (const o of others) {
    if (o.id === t.id || !o.ws?.branch || !o.ws.from) continue;
    const files = await changed(o.ws);
    if (files.length) rows.push(`- ${o.key} ${o.title} (${o.status === "pr" ? "รอ merge" : "กำลังทำ"}): ${files.slice(0, 15).join(", ")}`);
  }
  return rows.join("\n");
}

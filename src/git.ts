import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { childEnv } from "./agent";
import { stiliDir, type Project, type Task, type Workspace } from "./store";

export async function run(cwd: string, cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { cwd, env: childEnv(), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")}: ${(err || out).trim().slice(-800)}`);
  return out.trim();
}

export async function baseBranch(dir: string): Promise<string> {
  try {
    return (await run(dir, ["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).replace("origin/", "");
  } catch {
    return run(dir, ["git", "branch", "--show-current"]);
  }
}

export async function prepare(p: Project, t: Task): Promise<Workspace> {
  if (t.place === "folder") return { dir: p.path };
  const base = t.ws?.base ?? (await baseBranch(p.path));
  if (!base) throw new Error("หา branch หลักไม่เจอ (HEAD แบบ detached)");
  const branch = `stili/${t.id}`;
  const dir = join(stiliDir(p), "worktrees", t.id);
  await run(p.path, ["git", "fetch", "origin", base]).catch(() => {});
  const from = t.ws?.from ?? (await run(p.path, ["git", "rev-parse", "--verify", `origin/${base}`])
    .catch(() => run(p.path, ["git", "rev-parse", "--verify", base])));
  if (!existsSync(dir)) {
    const exists = await run(p.path, ["git", "rev-parse", "--verify", branch]).then(() => true, () => false);
    await run(p.path, ["git", "worktree", "add", dir, ...(exists ? [branch] : ["-b", branch, from])]);
    await copyEnv(p.path, dir);
  }
  return { dir, branch, base, from };
}

const SIGNATURE = "^[[:space:]]*co-authored-by:.*(claude|anthropic\\.com)|generated with \\[?claude code";
/** ตัดบรรทัดลายเซ็นของ Claude */
export const unsigned = (text: string) => text.split("\n")
  .filter((l) => !/^\s*co-authored-by:.*(claude|anthropic\.com)|generated with \[?claude code/i.test(l)).join("\n").trim();

/** เขียนข้อความ commit ที่ยังไม่เคย push ใหม่ให้ไม่มีลายเซ็น ที่ push ไปแล้วไม่แตะ */
async function scrub(ws: Workspace) {
  const pushed = await run(ws.dir, ["git", "rev-parse", "--verify", "-q", `origin/${ws.branch}`]).catch(() => "");
  // commit ของ branch หลักที่รวมเข้ามาไม่ใช่ของงานนี้ ห้ามเขียนใหม่
  const base = await run(ws.dir, ["git", "rev-parse", "--verify", "-q", `origin/${ws.base}`]).catch(() => "");
  const range = [`${ws.from}..${ws.branch}`, ...[pushed, base].filter(Boolean).map((r) => `^${r}`)];
  const messages = await run(ws.dir, ["git", "log", "--format=%B", ...range]);
  if (unsigned(messages) === messages.trim()) return;
  await run(ws.dir, ["env", "FILTER_BRANCH_SQUELCH_WARNING=1", "git", "filter-branch", "-f", "--msg-filter", `grep -viE '${SIGNATURE}' || true`, "--", ...range]);
  await run(ws.dir, ["git", "update-ref", "-d", `refs/original/refs/heads/${ws.branch}`]).catch(() => {});
}

export const merging = (dir: string) => run(dir, ["git", "rev-parse", "--verify", "-q", "MERGE_HEAD"]).then(() => true, () => false);

/** commit ที่ค้างใน worktree ของงาน คืน true ถ้า branch มี commit ใหม่จากจุดเริ่ม */
export async function commit(ws: Workspace, title: string, body: string): Promise<boolean> {
  if (!ws.branch?.startsWith("stili/")) throw new Error("commit ได้เฉพาะ branch ของงาน");
  // ระหว่าง merge ต้อง commit แม้ไฟล์จะกลับมาเหมือนเดิม
  const inMerge = await merging(ws.dir);
  if (inMerge || (await run(ws.dir, ["git", "status", "--porcelain"]))) {
    await run(ws.dir, ["git", "add", "-A"]);
    if (inMerge) {
      const check = await run(ws.dir, ["git", "diff", "--cached", "--check"]).then(() => "", (e: Error) => e.message);
      if (check.includes("conflict marker")) throw new Error(`ยังแก้ conflict ไม่หมด\n${check}`);
      await run(ws.dir, ["git", "commit", "--no-edit", "--cleanup=strip"]);
    } else await run(ws.dir, ["git", "commit", "-m", unsigned(title), "-m", unsigned(body || title)]);
  }
  await scrub(ws);
  return (await run(ws.dir, ["git", "rev-list", "--count", `${ws.from}..HEAD`])) !== "0";
}

/** push branch งานแล้วเปิด PR — server เป็นคนทำ ไม่ใช่ agent */
export async function openPr(ws: Workspace, t: Task, title: string, body: string): Promise<string> {
  if (!(await commit(ws, title, body))) throw new Error("ไม่มีการแก้ไขให้เปิด PR");
  if (ws.branch === ws.base) throw new Error(`ไม่ push branch ${ws.branch}`);
  await run(ws.dir, ["git", "push", "-u", "origin", ws.branch!]);
  if (t.prUrl) return t.prUrl; // มี PR แล้ว push ก็อัปเดตให้
  return run(ws.dir, ["gh", "pr", "create", "--base", ws.base!, "--head", ws.branch!, "--title", unsigned(title), "--body", unsigned(body || title)]);
}

/** คัดลอกไฟล์ .env ที่ gitignore อยู่เข้า worktree ใหม่ คัดลอกไม่ใช่ link เพื่อไม่ให้ agent แก้ของจริง */
export async function copyEnv(from: string, to: string) {
  const list = await run(from, ["git", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ":(glob)**/.env*"]).catch(() => "");
  for (const file of list.split("\0")) {
    if (!basename(file).startsWith(".env") || /(^|\/)(node_modules|\.stili)\//.test(file) || existsSync(join(to, file))) continue;
    mkdirSync(dirname(join(to, file)), { recursive: true });
    copyFileSync(join(from, file), join(to, file));
    // ถ้า worktree ไม่ได้ ignore ไฟล์นี้ มันจะติดเข้า commit
    if (!(await run(to, ["git", "check-ignore", "-q", file]).then(() => true, () => false))) rmSync(join(to, file));
  }
}

/** worktree ของงานย่อย แตกจาก branch ของงาน ณ ตอนนี้ */
export async function prepareStep(p: Project, t: Task, ws: Workspace, stepId: string): Promise<Workspace> {
  const branch = `${ws.branch}-${stepId}`;
  const dir = join(stiliDir(p), "worktrees", `${t.id}-${stepId}`);
  if (existsSync(dir)) await run(p.path, ["git", "worktree", "remove", "--force", dir]);
  const from = await run(ws.dir, ["git", "rev-parse", "HEAD"]);
  await run(p.path, ["git", "worktree", "add", "-B", branch, dir, from]);
  await copyEnv(ws.dir, dir);
  return { dir, branch, base: ws.branch, from };
}

/** รวมงานย่อยเข้า branch ของงาน ถ้าชนคืนรายชื่อไฟล์ และปล่อย conflict ไว้ใน worktree ของงานย่อยให้แก้ */
export async function mergeStep(ws: Workspace, step: Workspace): Promise<string | null> {
  try {
    await run(ws.dir, ["git", "merge", "--no-ff", "--no-edit", step.branch!]);
    return null;
  } catch (e) {
    await run(ws.dir, ["git", "merge", "--abort"]).catch(() => {});
    await run(step.dir, ["git", "merge", "--no-edit", ws.branch!]).catch(() => {});
    return (await run(step.dir, ["git", "diff", "--name-only", "--diff-filter=U"])) || (e as Error).message;
  }
}

export async function removeStep(p: Project, step: Workspace) {
  if (!step.branch?.startsWith("stili/")) throw new Error("ลบได้เฉพาะ worktree ของงานย่อย");
  await run(p.path, ["git", "worktree", "remove", "--force", step.dir]);
  await run(p.path, ["git", "branch", "-D", step.branch]);
}

export const hasRemote = (dir: string) => run(dir, ["git", "remote", "get-url", "origin"]).then(() => true, () => false);

/** งานที่รอรีวิวถูก merge หรือยัง */
export async function merged(p: Project, t: Task): Promise<"merged" | "closed" | "open"> {
  if (t.prUrl) {
    if (!t.prUrl.startsWith("https://")) return "open";
    const state = await run(p.path, ["gh", "pr", "view", t.prUrl, "--json", "state", "-q", ".state"]);
    return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";
  }
  const { branch, base, from } = t.ws ?? {};
  if (!branch || !base || !from) return "open";
  if ((await run(p.path, ["git", "rev-list", "--count", `${from}..${branch}`])) === "0") return "open";
  for (const target of [base, `origin/${base}`])
    if (await run(p.path, ["git", "merge-base", "--is-ancestor", branch, target]).then(() => true, () => false)) return "merged";
  return "open";
}

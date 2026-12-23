import { existsSync } from "node:fs";
import { join } from "node:path";
import { childEnv } from "./agent";
import { stiliDir, type Project, type Task } from "./store";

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

export interface Workspace { dir: string; branch: string; base: string; from: string }

export async function prepare(p: Project, t: Task): Promise<Workspace> {
  const base = await baseBranch(p.path);
  if (!base) throw new Error("หา branch หลักไม่เจอ (HEAD แบบ detached)");
  const branch = `stili/${t.id}`;
  const dir = join(stiliDir(p), "worktrees", t.id);
  await run(p.path, ["git", "fetch", "origin", base]).catch(() => {});
  const from = await run(p.path, ["git", "rev-parse", "--verify", `origin/${base}`])
    .catch(() => run(p.path, ["git", "rev-parse", "--verify", base]));
  if (!existsSync(dir)) {
    const exists = await run(p.path, ["git", "rev-parse", "--verify", branch]).then(() => true, () => false);
    await run(p.path, ["git", "worktree", "add", dir, ...(exists ? [branch] : ["-b", branch, from])]);
  }
  return { dir, branch, base, from };
}

/** commit ที่ค้าง แล้ว push branch งานและเปิด draft PR — server เป็นคนทำ ไม่ใช่ agent */
export async function openPr(ws: Workspace, t: Task, title: string, body: string): Promise<string> {
  if (await run(ws.dir, ["git", "status", "--porcelain"])) {
    await run(ws.dir, ["git", "add", "-A"]);
    await run(ws.dir, ["git", "commit", "-m", title, "-m", body]);
  }
  if ((await run(ws.dir, ["git", "rev-list", "--count", `${ws.from}..HEAD`])) === "0")
    throw new Error("ไม่มีการแก้ไขให้เปิด PR");
  if (ws.branch === ws.base || !ws.branch.startsWith("stili/")) throw new Error(`ไม่ push branch ${ws.branch}`);
  await run(ws.dir, ["git", "push", "-u", "origin", ws.branch]);
  const full = t.issue ? `${body}\n\nCloses #${t.issue}` : body;
  return run(ws.dir, ["gh", "pr", "create", "--draft", "--base", ws.base, "--head", ws.branch, "--title", title, "--body", full]);
}

export async function labeledIssues(p: Project, label: string): Promise<{ number: number; title: string; body: string }[]> {
  const out = await run(p.path, ["gh", "issue", "list", "--label", label, "--state", "open", "--limit", "20", "--json", "number,title,body"]);
  return JSON.parse(out);
}

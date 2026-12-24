// git และการอ่านคำตอบของ Orchestrator
import { expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as git from "../src/git";
import * as store from "../src/store";
import * as teams from "../src/teams";
import { parseVerdict } from "../src/verdict";
import { sandbox, sh } from "./fixtures";

setDefaultTimeout(30_000);

const block = (v: object) => "ผลตรวจ\n```json\n" + JSON.stringify(v) + "\n```";
const step = (id: string, extra: object = {}) => ({ id, title: `งาน ${id}`, accept: "มีไฟล์", instructions: `ทำ ${id}`, ...extra });
const assign = (tasks: object[]) => block({ action: "assign", tasks });
const card = (p: store.Project) => store.addTask(p, { title: "x", source: "web", team: teams.autoTeam() });

test("parseVerdict takes the last json block and rejects incomplete ones", () => {
  expect(parseVerdict(block({ action: "escalate", reason: "x" }))).toEqual({ action: "escalate", reason: "x" });
  expect(parseVerdict(block({ action: "done", title: "t" }))).toBeNull();
  expect(parseVerdict(block({ action: "dispatch", tasks: [] }))).toBeNull();
  expect(parseVerdict("ไม่มี json")).toBeNull();
});

test("a plain folder can only be used in folder mode", () => {
  const { root } = sandbox();
  const p = store.addProject(root);
  expect(p.git).toBe(false);
  expect(() => store.addTask(p, { title: "x", source: "web", team: teams.autoTeam(), place: "worktree" })).toThrow();
  expect(store.addTask(p, { title: "x", source: "web", team: teams.autoTeam() }).place).toBe("folder");
});

test("git.commit refuses a branch that is not a task branch", () => {
  expect(git.commit({ dir: ".", branch: "main" }, "t", "b")).rejects.toThrow("branch ของงาน");
});

test("ignored .env files are copied into worktrees and never committed", async () => {
  const { repo } = sandbox();
  writeFileSync(join(repo, ".gitignore"), ".env*\n");
  sh(repo, "git", "add", ".gitignore");
  sh(repo, "git", "commit", "-qm", "ignore");
  sh(repo, "git", "push", "-q", "origin", "main");
  writeFileSync(join(repo, ".env"), "SECRET=1\n");
  const p = store.addProject(repo);
  const ws = await git.prepare(p, card(p));
  expect(readFileSync(join(ws.dir, ".env"), "utf8")).toBe("SECRET=1\n");
  writeFileSync(join(ws.dir, "a.txt"), "x");
  await git.commit(ws, "a", "a");
  expect(sh(repo, "git", "log", "--all", "--name-only", "--format=")).not.toMatch(/^\.env$/m);
});

test("without a remote the branch waits for review and closes once merged", async () => {
  const { repo } = sandbox();
  sh(repo, "git", "remote", "remove", "origin");
  const p = store.addProject(repo);
  const t = card(p);
  const ws = await git.prepare(p, t);
  writeFileSync(join(ws.dir, "a.txt"), "x");
  await git.commit(ws, "a", "a");
  const done = { ...t, ws };
  expect(await git.merged(p, done)).toBe("open");
  sh(repo, "git", "merge", "-q", ws.branch!);
  expect(await git.merged(p, done)).toBe("merged");
});

test("tidy removes unused worktrees but keeps unsaved work and every branch", async () => {
  const { repo } = sandbox();
  const p = store.addProject(repo);
  const [a, b, c] = [card(p), card(p), card(p)];
  const [clean, dirty, used] = [await git.prepare(p, a), await git.prepare(p, b), await git.prepare(p, c)];
  writeFileSync(join(dirty.dir, "draft.txt"), "ค้าง");
  await git.tidy(p, (name) => name === a.id || name === b.id);
  expect([clean, dirty, used].map((w) => existsSync(w.dir))).toEqual([false, true, true]);
  expect(sh(repo, "git", "branch", "--list", clean.branch!)).toContain(clean.branch!);
});

test("assign is validated", () => {
  expect(parseVerdict(assign([step("1", { after: ["2"] }), step("2", { after: ["1"] })]))).toBeNull();
  expect(parseVerdict(assign([step("1", { after: ["9"] })]))).toBeNull();
  expect(parseVerdict(assign(Array.from({ length: 9 }, (_, i) => step(String(i)))))).toBeNull();
  expect(parseVerdict(assign([step("1", { model: "gpt", role: "boss" })]))).toMatchObject({ tasks: [{ role: "coder" }] });
  expect(parseVerdict(assign([step("1", { model: "opus" })]))).not.toHaveProperty("tasks.0.model");
});

test("git.commit drops Claude signatures from commits that are not pushed yet, never from pushed ones", async () => {
  const { repo } = sandbox();
  const p = store.addProject(repo);
  const task = store.addTask(p, { title: "x", body: "", source: "web", team: teams.cliTeam() });
  const ws = await git.prepare(p, task);
  const trailer = "Co-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>";
  const make = (name: string) => sh(ws.dir, "sh", "-c", `echo ${name} > ${name} && git add -A && git commit -qm ${name} -m '${trailer}'`);
  make("pushed");
  sh(ws.dir, "git", "push", "-q", "origin", ws.branch!);
  const before = sh(ws.dir, "git", "rev-parse", "HEAD");
  make("local");
  await git.commit(ws, "เพิ่มไฟล์", `รายละเอียด\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n${trailer}`);
  expect(sh(ws.dir, "git", "log", "--format=%B", `${before}..HEAD`)).not.toMatch(/claude/i);
  expect(sh(ws.dir, "git", "log", "-1", "--format=%B", before)).toContain(trailer);
  expect(sh(ws.dir, "git", "merge-base", "HEAD", before)).toBe(before);
  expect(git.unsigned("a\nCo-Authored-By: Somchai <s@x.com>")).toContain("Somchai");
});

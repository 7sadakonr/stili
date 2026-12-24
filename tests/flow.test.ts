import { expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { RateLimited, type AgentLike, type AgentOptions } from "../src/agent";
import { Flow } from "../src/flow";
import * as git from "../src/git";
import { CONTINUE, type Deps } from "../src/runner";
import * as store from "../src/store";
import { autoTeam } from "../src/teams";
import { parseVerdict } from "../src/verdict";
import { sandbox, sh } from "./fixtures";

setDefaultTimeout(30_000);

const block = (v: object) => "```json\n" + JSON.stringify(v) + "\n```";
const step = (id: string, extra: object = {}) => ({ id, title: `งาน ${id}`, accept: "มีไฟล์", instructions: `ทำ ${id}`, ...extra });
const assign = (tasks: object[], extra: object = {}) => block({ action: "assign", tasks, ...extra });
const done = () => block({ action: "done", title: "feat: เสร็จ", summary: "ทำแล้ว", risk: "ต่ำ" });
const pass = () => block({ pass: true, reason: "เห็นไฟล์แล้ว" });

type Script = (o: AgentOptions, text: string) => Promise<string> | string;
const fake = (script: Script): Deps["agent"] => (o) => ({
  busy: false,
  ask: async (t) => { o.onSession?.(`s-${o.role}`); return script(o, t); },
  say() {}, interrupt() {}, kill() {},
}) satisfies AgentLike;

/** Advisor ตอบตามลำดับ worker เขียนไฟล์ชื่อตาม id ตัวเอง */
function cast(advisor: string[], worker?: Script, reviewer: Script = pass) {
  const heard: string[] = [];
  const agent = fake((o, text) => {
    if (o.role === "advisor") { heard.push(text); return advisor.shift() ?? done(); }
    if (o.role === "reviewer") return reviewer(o, text);
    if (worker) return worker(o, text);
    writeFileSync(join(o.cwd, `${o.role}.txt`), o.role);
    return `เขียน ${o.role}.txt`;
  });
  return { heard, agent };
}

function setup() {
  const s = sandbox();
  const p = store.addProject(s.repo);
  return { ...s, p, task: store.addTask(p, { title: "เพิ่มไฟล์", source: "web", team: autoTeam(), auto: true }) };
}
const current = (id: string) => store.findTask(id)!;
const prs = () => {
  const opened: { branch: string; body: string }[] = [];
  return { opened, openPr: (async (ws, t, title, body) => { await git.commit(ws, title, body); opened.push({ branch: ws.branch!, body }); return "https://example.com/pull/1"; }) as typeof git.openPr };
};

test("assign is validated", () => {
  expect(parseVerdict(assign([step("1", { after: ["2"] }), step("2", { after: ["1"] })]))).toBeNull();
  expect(parseVerdict(assign([step("1", { after: ["9"] })]))).toBeNull();
  expect(parseVerdict(assign(Array.from({ length: 9 }, (_, i) => step(String(i)))))).toBeNull();
  expect(parseVerdict(assign([step("1", { model: "gpt", role: "boss" })]))).toMatchObject({ tasks: [{ role: "coder" }] });
  expect(parseVerdict(assign([step("1", { model: "opus" })]))).not.toHaveProperty("tasks.0.model");
});

test("one small task runs in the task worktree and ends in a PR with the check results", async () => {
  const { p, task, repo } = setup();
  const { opened, openPr } = prs();
  const dirs: string[] = [];
  const { agent } = cast([assign([step("1", { model: "haiku" })], { checks: ["test -f w1.txt"] })], (o) => {
    dirs.push(basename(o.cwd));
    writeFileSync(join(o.cwd, "w1.txt"), "x");
    return "เสร็จ";
  });
  await new Flow(task, p, { agent, openPr }).start();
  expect(current(task.id)).toMatchObject({ status: "pr", prUrl: "https://example.com/pull/1", steps: [{ status: "done", isolated: false }] });
  expect(current(task.id).team.members.map((m) => [m.id, m.model])).toEqual([["advisor", "opus"], ["reviewer", "sonnet"], ["w1", "sonnet"]]);
  expect(dirs).toEqual([task.id]);
  expect(opened[0]!.body).toContain("`test -f w1.txt` ผ่าน");
  expect(opened[0]!.body).toContain("ต่ำ");
  expect(sh(repo, "git", "status", "--porcelain")).toBe("");
});

test("workers use the configured workerModel, not the one in the assign", async () => {
  const { p, task } = setup();
  store.saveConfig({ workerModel: "haiku" });
  const { openPr } = prs();
  const { agent } = cast([assign([step("1", { model: "opus" })])]);
  await new Flow(task, p, { agent, openPr }).start();
  expect(current(task.id).team.members.find((m) => m.id === "w1")?.model).toBe("haiku");
});

test("independent steps run in parallel worktrees, dependents wait, and everything merges", async () => {
  const { p, task, repo } = setup();
  const { openPr } = prs();
  let running = 0, peak = 0;
  const order: string[] = [];
  const { agent } = cast([assign([step("a"), step("b"), step("c", { after: ["a", "b"] })])], async (o) => {
    order.push(o.role);
    peak = Math.max(peak, ++running);
    if (o.role === "w3") expect([existsSync(join(o.cwd, "w1.txt")), existsSync(join(o.cwd, "w2.txt"))]).toEqual([true, true]);
    for (let i = 0; i < 200 && o.role !== "w3" && order.length < 2; i++) await Bun.sleep(10);
    await Bun.sleep(50);
    writeFileSync(join(o.cwd, `${o.role}.txt`), o.role);
    running--;
    return "เสร็จ";
  });
  await new Flow(task, p, { agent, openPr }).start();
  expect(current(task.id).status).toBe("pr");
  expect(peak).toBe(2);
  expect(order[2]).toBe("w3");
  expect(sh(repo, "git", "ls-tree", "--name-only", `stili/${task.id}`).split("\n")).toEqual(expect.arrayContaining(["w1.txt", "w2.txt", "w3.txt"]));
  expect(sh(repo, "git", "worktree", "list").split("\n").length).toBe(2);
  expect(sh(repo, "git", "branch", "--list", "stili/*").trim()).toContain(task.id);
  expect(sh(repo, "git", "branch", "--list", `stili/${task.id}-*`)).toBe("");
});

test("a merge conflict goes back to the worker who resolves it", async () => {
  const { p, task, repo } = setup();
  const { openPr } = prs();
  const { agent } = cast([assign([step("a"), step("b")])], async (o, text) => {
    const file = join(o.cwd, "shared.txt");
    if (text.includes("ชนกัน")) {
      expect(readFileSync(file, "utf8")).toContain("<<<<<<<");
      writeFileSync(file, "w1\nw2\n");
      return "แก้ conflict แล้ว";
    }
    await Bun.sleep(o.role === "w2" ? 120 : 10);
    writeFileSync(file, `${o.role}\n`);
    return "เสร็จ";
  });
  await new Flow(task, p, { agent, openPr }).start();
  expect(current(task.id).status).toBe("pr");
  expect(sh(repo, "git", "show", `stili/${task.id}:shared.txt`)).toBe("w1\nw2");
});

test("a failing step gets advice on the second try and waits for a human after the third", async () => {
  const { p, task } = setup();
  const { opened, openPr } = prs();
  const told: string[] = [];
  const { heard, agent } = cast(
    [assign([step("1")]), "ลองดูไฟล์ sum.js"],
    (o, text) => { told.push(text); return "คิดว่าเสร็จ"; },
    () => block({ pass: false, reason: "ไม่มีไฟล์" }),
  );
  await new Flow(task, p, { agent, openPr }).start();
  expect(told).toHaveLength(3);
  expect(told[2]).toContain("ลองดูไฟล์ sum.js");
  expect(heard).toHaveLength(2);
  expect(opened).toHaveLength(0);
  expect(current(task.id)).toMatchObject({ status: "escalated", steps: [{ status: "failed", attempts: 3 }] });
});

test("an unclear task comes back with questions, and the answer continues it", async () => {
  const { p, task } = setup();
  const { openPr } = prs();
  const first = cast([block({ action: "needs_info", questions: ["ใช้ฐานข้อมูลอะไร"] })]);
  await new Flow(task, p, { agent: first.agent, openPr }).start();
  expect(current(task.id).reason).toContain("ใช้ฐานข้อมูลอะไร");
  store.updateTask(task.id, { status: "queued", followup: { member: "advisor", text: "sqlite" } });
  const next = cast([assign([step("1")])]);
  await new Flow(current(task.id), p, { agent: next.agent, openPr }).start();
  expect(next.heard[0]).toBe("sqlite");
  expect(current(task.id).status).toBe("pr");
});

test("after a restart only unfinished steps run again", async () => {
  const { p, task } = setup();
  const { openPr } = prs();
  const runs: string[] = [];
  let limited = true;
  const worker: Script = (o, text) => {
    runs.push(`${o.role}:${text === CONTINUE ? "ต่อ" : "เริ่ม"}`);
    if (o.role === "w2" && limited) { limited = false; throw new RateLimited(Date.now() + 1000); }
    writeFileSync(join(o.cwd, `${o.role}.txt`), o.role);
    return "เสร็จ";
  };
  await new Flow(task, p, { agent: cast([assign([step("a"), step("b", { after: ["a"] })])], worker).agent, openPr }).start();
  expect(current(task.id)).toMatchObject({ status: "queued", steps: [{ status: "done" }, { status: "doing" }] });
  await new Flow(current(task.id), p, { agent: cast([], worker).agent, openPr }).start();
  expect(runs).toEqual(["w1:เริ่ม", "w2:เริ่ม", "w2:ต่อ"]);
  expect(current(task.id).status).toBe("pr");
});

test("a follow-up on an open PR adds a step and keeps the same PR", async () => {
  const { p, task } = setup();
  const { opened, openPr } = prs();
  await new Flow(task, p, { agent: cast([assign([step("1")])]).agent, openPr }).start();
  store.updateTask(task.id, { status: "queued", followup: { member: "advisor", text: "เพิ่มอีกไฟล์" } });
  await new Flow(current(task.id), p, { agent: cast([assign([step("1")])]).agent, openPr }).start();
  expect(current(task.id).steps!.map((s) => s.id)).toEqual(["w1", "w2"]);
  expect(current(task.id).status).toBe("pr");
  expect(opened).toHaveLength(2);
});

test("ignored .env files are copied into worktrees and never committed", async () => {
  const { p, task, repo } = setup();
  const { openPr } = prs();
  writeFileSync(join(repo, ".gitignore"), ".env*\n");
  sh(repo, "git", "add", ".gitignore");
  sh(repo, "git", "commit", "-qm", "ignore");
  sh(repo, "git", "push", "-q", "origin", "main");
  writeFileSync(join(repo, ".env"), "SECRET=1\n");
  const seen: string[] = [];
  const { agent } = cast([assign([step("a"), step("b")])], (o) => {
    seen.push(readFileSync(join(o.cwd, ".env"), "utf8"));
    writeFileSync(join(o.cwd, `${o.role}.txt`), "x");
    return "เสร็จ";
  });
  await new Flow(task, p, { agent, openPr }).start();
  expect(seen).toEqual(["SECRET=1\n", "SECRET=1\n"]);
  expect(sh(repo, "git", "ls-tree", "-r", "--name-only", `stili/${task.id}`)).not.toContain(".env\n");
  expect(sh(repo, "git", "log", "--all", "--name-only", "--format=")).not.toMatch(/^\.env$/m);
});

test("without a remote the branch waits for review and closes once merged", async () => {
  const { p, task, repo } = setup();
  sh(repo, "git", "remote", "remove", "origin");
  await new Flow(task, p, { agent: cast([assign([step("1")])]).agent }).start();
  expect(current(task.id).status).toBe("done");
  expect(await git.merged(p, current(task.id))).toBe("open");
  sh(repo, "git", "merge", "-q", `stili/${task.id}`);
  expect(await git.merged(p, current(task.id))).toBe("merged");
});

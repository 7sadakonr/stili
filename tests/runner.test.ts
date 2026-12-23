import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentLike, AgentOptions } from "../src/agent";
import * as git from "../src/git";
import { Run, type Deps } from "../src/runner";
import * as store from "../src/store";
import * as teams from "../src/teams";
import { parseVerdict } from "../src/verdict";
import { sandbox, sh } from "./fixtures";

const block = (v: object) => "ผลตรวจ\n```json\n" + JSON.stringify(v) + "\n```";
const dispatch = (...tasks: [string, string][]) => block({ action: "dispatch", tasks: tasks.map(([to, instructions]) => ({ to, instructions })) });
const done = () => block({ action: "done", title: "fix: sum", summary: "ใช้ +" });

function fake(script: (o: AgentOptions, text: string) => Promise<string> | string): Deps["agent"] {
  return (o) => ({
    busy: false,
    ask: async (t) => { o.onSession?.(`s-${o.role}`); return script(o, t); },
    say() {}, interrupt() {}, kill() {},
  }) satisfies AgentLike;
}
const fix = (dir: string) => writeFileSync(join(dir, "sum.js"), "export const sum = (a, b) => a + b;\n");
function setup(teamId = "bugfix", place?: store.Place) {
  const s = sandbox();
  const p = store.addProject(s.repo);
  return { ...s, p, task: store.addTask(p, { title: "sum ผิด", source: "web", team: teams.team(teamId)!, place }) };
}

test("parseVerdict takes the last json block and rejects incomplete ones", () => {
  expect(parseVerdict(block({ action: "escalate", reason: "x" }))).toEqual({ action: "escalate", reason: "x" });
  expect(parseVerdict(block({ action: "done", title: "t" }))).toBeNull();
  expect(parseVerdict(block({ action: "dispatch", tasks: [] }))).toBeNull();
  expect(parseVerdict("ไม่มี json")).toBeNull();
});

test("a pr team opens a ready PR and pushes only the task branch", async () => {
  const { p, task, remote, repo, root } = setup();
  // gh ปลอมที่จดคำสั่งไว้ตรวจ
  const log = join(root, "gh.log");
  writeFileSync(join(root, "gh"), `#!/bin/sh\necho "$@" >> ${log}\necho https://example.com/pull/1\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${root}:${path}`;
  try {
    const replies = [dispatch(["worker", "แก้ sum"]), done()];
    await new Run(task, p, {
      agent: fake((o) => {
        if (o.role === "orchestrator") return replies.shift()!;
        fix(o.cwd);
        return "แก้แล้ว";
      }),
    }).start();
  } finally {
    process.env.PATH = path;
  }
  expect(store.findTask(task.id)).toMatchObject({ status: "pr", round: 1, prUrl: "https://example.com/pull/1", sessions: { orchestrator: "s-orchestrator", worker: "s-worker" } });
  expect(sh(root, "cat", log)).toContain("pr create");
  expect(sh(root, "cat", log)).not.toContain("--draft");
  expect(sh(remote, "git", "show", `stili/${task.id}:sum.js`)).toContain("a + b");
  expect(sh(remote, "git", "show", "main:sum.js")).toContain("a - b");
  expect(sh(repo, "git", "status", "--porcelain")).toBe("");
  expect(store.memory(p)).toContain("sum ผิด");
});

test("members of one dispatch run in parallel and one failure is reported to the lead", async () => {
  const { p, task, remote } = setup("dev");
  let running = 0, peak = 0;
  const heard: string[] = [];
  const replies = [dispatch(["writer", "แก้ sum"], ["คนเทสต์", "เทสต์"]), done()];
  await new Run(task, p, {
    agent: fake(async (o, text) => {
      if (o.role === "lead") { heard.push(text); return replies.shift()!; }
      peak = Math.max(peak, ++running);
      await Bun.sleep(30);
      running--;
      if (o.role === "tester") throw new Error("เครื่องมือพัง");
      fix(o.cwd);
      return "แก้แล้ว";
    }),
  }).start();
  expect(peak).toBe(2);
  expect(heard[1]).toContain("แก้แล้ว");
  expect(heard[1]).toContain("ทำงานล้มเหลว\nเครื่องมือพัง");
  // ทีมแบบ branch commit ไว้แต่ไม่ push
  expect(store.findTask(task.id)).toMatchObject({ status: "done" });
  expect(sh(p.path, "git", "show", `stili/${task.id}:sum.js`)).toContain("a + b");
  expect(sh(remote, "git", "branch", "--list", "stili/*")).toBe("");
});

test("a solo agent in the real folder leaves its edits uncommitted", async () => {
  const { p, task, repo } = setup("solo", "folder");
  await new Run(task, p, { agent: fake((o) => { fix(o.cwd); return "เสร็จ"; }) }).start();
  expect(store.findTask(task.id)).toMatchObject({ status: "done", ws: { dir: p.path } });
  expect(sh(repo, "git", "status", "--porcelain")).toContain("sum.js");
});

test("a follow-up resumes the saved session with only the new message", async () => {
  const { p, task } = setup("solo");
  const seen: [string | undefined, string][] = [];
  const agent = fake((o, text) => { seen.push([o.resume, text]); return "ตอบ"; });
  await new Run(task, p, { agent }).start();
  const next = store.updateTask(task.id, { status: "queued", followup: { member: "agent", text: "ทำต่อ" } });
  await new Run(next, p, { agent }).start();
  expect(seen[1]).toEqual(["s-agent", "ทำต่อ"]);
  expect(store.findTask(task.id)!.followup).toBeUndefined();
});

test("chatting with a member of a pr team does not open a PR", async () => {
  const { p, task } = setup();
  const next = store.updateTask(task.id, { followup: { member: "advisor", text: "คิดว่าไง" } });
  let opened = 0;
  await new Run(next, p, { agent: fake(() => "เวิร์ค"), openPr: async () => { opened++; return "x"; } }).start();
  expect(opened).toBe(0);
  expect(store.findTask(task.id)!.status).toBe("done");
});

test("escalates after the round limit; consulting a read-only member is free", async () => {
  const { p, task } = setup();
  let n = 0;
  await new Run(task, p, {
    agent: fake((o) => (o.role === "orchestrator" ? dispatch([n++ ? "worker" : "advisor", "อีกที"]) : "ไม่ผ่าน")),
  }).start();
  expect(store.findTask(task.id)).toMatchObject({ status: "escalated", round: 3 });
  expect(n).toBe(5);
});

test("pr team that changed nothing escalates instead of opening a PR", async () => {
  const { p, task } = setup();
  await new Run(task, p, { agent: fake(done) }).start();
  expect(store.findTask(task.id)!.reason).toContain("ไม่มีการแก้ไข");
});

test("risky tool waits for the user and the answer reaches the agent", async () => {
  const { p, task } = setup();
  let reply: unknown;
  const run = new Run(task, p, {
    agent: fake(async (o) => {
      reply = await o.onTool({ tool: "Bash", input: { command: "git push" } });
      return block({ action: "escalate", reason: "จบ" });
    }),
  });
  const finished = run.start();
  while (!run.questions.length) await Bun.sleep(10);
  expect(run.states().orchestrator).toBe("waiting");
  run.answer(run.questions[0]!.id, { allow: false, message: "ห้าม" });
  await finished;
  expect(reply).toEqual({ behavior: "deny", message: "ห้าม" });
});

test("stop ends the task as stopped", async () => {
  const { p, task } = setup();
  const run = new Run(task, p, { agent: fake(async (o) => { await o.onTool({ tool: "AskUserQuestion", input: {} }); throw new Error("killed"); }) });
  const finished = run.start();
  while (!run.questions.length) await Bun.sleep(10);
  run.stop();
  await finished;
  expect(store.findTask(task.id)!.status).toBe("stopped");
});

test("a plain folder can only be used in folder mode", () => {
  const { root } = sandbox();
  const p = store.addProject(root);
  expect(p.git).toBe(false);
  expect(() => store.addTask(p, { title: "x", source: "web", team: teams.team("solo")!, place: "worktree" })).toThrow();
  expect(store.addTask(p, { title: "x", source: "web", team: teams.team("solo")! }).place).toBe("folder");
});

test("teams need one lead and a sane model name", () => {
  sandbox();
  const base = { name: "t", members: [{ id: "a", name: "A", model: "sonnet", lead: true }] };
  expect(teams.saveTeam(base).finish).toBe("branch");
  expect(() => teams.saveTeam({ ...base, name: "u", members: [{ ...base.members[0], lead: false }] })).toThrow("หัวหน้า");
  expect(() => teams.saveTeam({ ...base, name: "v", members: [{ ...base.members[0], model: "--dangerously-skip-permissions" }] })).toThrow("model");
  expect(() => teams.saveTeam(base)).toThrow("มีทีมชื่อนี้แล้ว");
});

test("git.commit refuses a branch that is not a task branch", () => {
  expect(git.commit({ dir: ".", branch: "main" }, "t", "b")).rejects.toThrow("branch ของงาน");
});

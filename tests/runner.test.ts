import { expect, test, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { RateLimited, type AgentLike, type AgentOptions } from "../src/agent";
import * as git from "../src/git";
import { Run, type Deps } from "../src/runner";
import * as store from "../src/store";
import * as teams from "../src/teams";
import { parseVerdict } from "../src/verdict";
import { sandbox, sh } from "./fixtures";

setDefaultTimeout(30_000);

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
function setup(teamId = "bugfix", place?: store.Place, patch: Partial<teams.Team> = { verify: false }) {
  const s = sandbox();
  const p = store.addProject(s.repo);
  return { ...s, p, task: store.addTask(p, { title: "sum ผิด", source: "web", team: { ...teams.team(teamId)!, ...patch }, place }) };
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
    openPr: async () => "https://example.test/pr/1",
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
  // commit ใน branch ของงาน การ push เป็นหน้าที่ของ openPr
  expect(store.findTask(task.id)).toMatchObject({ status: "pr", prUrl: "https://example.test/pr/1" });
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

test("a card that changed nothing says why there is no PR", async () => {
  const { p, task } = setup();
  await new Run(task, p, { agent: fake(done) }).start();
  expect(store.findTask(task.id)).toMatchObject({ status: "done", reason: "ไม่มีไฟล์ที่เปลี่ยน จึงไม่มี PR" });
});

test("without allow all, a risky tool waits for the user and the answer reaches the agent", async () => {
  const { p, task } = setup("bugfix", undefined, { verify: false, allowAll: false });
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
  const { p, task } = setup("bugfix", undefined, { verify: false, allowAll: false });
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
  expect(teams.saveTeam({ ...base, name: "t", finish: "branch" } as any).finish).toBe("pr");
  expect(() => teams.saveTeam({ ...base, name: "u", members: [{ ...base.members[0], lead: false }] })).toThrow("หัวหน้า");
  expect(() => teams.saveTeam({ ...base, name: "v", members: [{ ...base.members[0], model: "--dangerously-skip-permissions" }] })).toThrow("model");
  expect(() => teams.saveTeam(base)).toThrow("มีทีมชื่อนี้แล้ว");
});

test("git.commit refuses a branch that is not a task branch", () => {
  expect(git.commit({ dir: ".", branch: "main" }, "t", "b")).rejects.toThrow("branch ของงาน");
});

const plan = (checks: string[] = []) => block({ action: "plan", stories: [{ title: "แก้ sum", accept: "sum(2,3) = 5" }], checks });
/** หัวหน้าตอบตามลำดับ ลูกทีมทำตามที่กำหนด */
function scripted(lead: string[], member: (o: AgentOptions, text: string) => string) {
  const heard: string[] = [];
  return { heard, agent: fake((o, text) => { if (o.role === "lead" || o.role === "orchestrator") { heard.push(text); return lead.shift() ?? done(); } return member(o, text); }) };
}

test("with allow all, ordinary tools run and unrecoverable ones are refused without asking", async () => {
  const { p, task } = setup();
  const replies: any[] = [];
  const run = new Run(task, p, {
    agent: fake(async (o) => {
      for (const command of ["npm install zod", "git push -f origin main"]) replies.push(await o.onTool({ tool: "Bash", input: { command } }));
      replies.push(await o.onTool({ tool: "AskUserQuestion", input: {} }));
      return block({ action: "escalate", reason: "จบ" });
    }),
    judge: async () => '{"decision":"allow","reason":"ใช้ในงาน"}',
  });
  await run.start();
  expect(replies.map((r) => r.behavior)).toEqual(["allow", "deny", "deny"]);
  expect(run.questions).toEqual([]);
  expect(store.findTask(task.id)!.permissions!.map((x) => [x.what, x.behavior, x.by])).toEqual([["npm install zod", "allow", "ai"], ["git push -f origin main", "deny", "rule"]]);
});

test("a plan is followed straight away and failing checks send the work back", async () => {
  const { p, task } = setup("dev", undefined, {});
  let writes = 0;
  const { heard, agent } = scripted(
    [plan(["bun test"]), dispatch(["writer", "แก้"]), done(), dispatch(["writer", "แก้ใหม่"]), done()],
    (o) => {
      if (o.role === "verifier") return block({ pass: true, reason: "เทสต์ผ่าน" });
      writeFileSync(join(o.cwd, "sum.js"), writes++ ? "export const sum = (a, b) => a + b;\n" : "export const sum = (a, b) => a * b;\n");
      return "แก้แล้ว";
    },
  );
  await new Run(task, p, { agent, openPr: async () => "https://example.test/pr/1" }).start();
  expect(heard[1]).toContain("ไม่ต้องรออนุมัติ");
  expect(heard[3]).toContain("คำสั่งตรวจ `bun test` ไม่ผ่าน");
  expect(store.findTask(task.id)).toMatchObject({ status: "pr", round: 2, plan: { checks: ["bun test"] } });
});

test("the reviewer can reject, and the task escalates without a PR after the limit", async () => {
  const { p, task } = setup("dev", undefined, { finish: "pr", maxRounds: 2 });
  let opened = 0;
  const { agent } = scripted([plan(), dispatch(["writer", "แก้"]), done(), done()], (o) => {
    if (o.role === "verifier") return block({ pass: false, reason: "ยังไม่มีหลักฐาน" });
    fix(o.cwd);
    return "แก้แล้ว";
  });
  await new Run(task, p, { agent, openPr: async () => { opened++; return "x"; } }).start();
  expect(opened).toBe(0);
  expect(store.findTask(task.id)!.reason).toContain("ยังไม่มีหลักฐาน");
});

test("a team with verify is asked for a plan first", async () => {
  const { p, task } = setup("dev", undefined, {});
  const { heard, agent } = scripted([dispatch(["writer", "แก้"]), plan(), dispatch(["writer", "แก้"]), done()], (o) => {
    if (o.role === "verifier") return block({ pass: true, reason: "ok" });
    fix(o.cwd);
    return "แก้แล้ว";
  });
  await new Run(task, p, { agent, openPr: async () => "https://example.test/pr/1" }).start();
  expect(heard[1]).toContain("ส่ง plan");
  expect(store.findTask(task.id)!.status).toBe("pr");
});

test("the lead may ask once during the interview round only", async () => {
  const { p, task } = setup("solo", undefined, {});
  store.updateTask(task.id, { interview: true });
  const replies: string[] = [];
  const run = new Run(store.findTask(task.id)!, p, {
    agent: fake(async (o) => {
      for (let i = 0; i < 2; i++) replies.push((await o.onTool({ tool: "AskUserQuestion", input: {} })).behavior);
      return "เสร็จ";
    }),
  });
  const finished = run.start();
  while (!run.questions.length) await Bun.sleep(10);
  run.answer(run.questions[0]!.id, { allow: true, answers: {} });
  await finished;
  expect(replies).toEqual(["allow", "deny"]);
});

test("a rate limit puts the task back in the queue and it resumes with the same session", async () => {
  const { p, task } = setup("solo", undefined, {});
  const seen: [string | undefined, string][] = [];
  let limited = true;
  const agent = fake((o, text) => {
    seen.push([o.resume, text]);
    if (limited) { limited = false; throw new RateLimited(Date.now() + 1000); }
    return "เสร็จ";
  });
  await new Run(task, p, { agent }).start();
  const paused = store.findTask(task.id)!;
  expect(paused.status).toBe("queued");
  expect(paused.waitUntil!).toBeGreaterThan(Date.now() + 30_000);
  await new Run(paused, p, { agent }).start();
  expect(seen[1]![0]).toBe("s-agent");
  expect(seen[1]![1]).toContain("limit");
  expect(store.findTask(task.id)).toMatchObject({ status: "done" });
  expect(store.findTask(task.id)!.waitUntil).toBeUndefined();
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

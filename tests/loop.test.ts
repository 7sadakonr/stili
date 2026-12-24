import { expect, test, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { RateLimited, type AgentLike, type AgentOptions } from "../src/agent";
import { decisions } from "../src/batch";
import { Flow } from "../src/flow";
import * as git from "../src/git";
import { exhausted, goalBrief, looping } from "../src/loop";
import type { Deps } from "../src/runner";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { autoTeam } from "../src/teams";
import { sandbox } from "./fixtures";

setDefaultTimeout(30_000);

const block = (v: object) => "```json\n" + JSON.stringify(v) + "\n```";
const assign = () => block({ action: "assign", tasks: [{ id: "1", title: "งาน", accept: "มีไฟล์", instructions: "ทำ" }] });
const done = () => block({ action: "done", title: "feat: เสร็จ", summary: "ทำแล้ว", risk: "ต่ำ" });
const verdict = (pass: boolean, reason: string) => block({ pass, reason });
const until = async (f: () => unknown) => { for (let i = 0; i < 500 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };

function setup(config: Partial<store.Config> = {}) {
  const s = sandbox();
  store.saveConfig({ unattended: true, ...config });
  const p = store.addProject(s.repo);
  return { ...s, p, task: store.addTask(p, { title: "เพิ่มไฟล์", body: "ต้องมีสองไฟล์", source: "web", team: autoTeam(), auto: true }) };
}
const current = (id: string) => store.findTask(id)!;

/** Orchestrator ตอบตามลำดับ (หมดแล้วตอบ done) ผู้ตรวจเป้าหมายตอบตาม goals ผู้ตรวจงานย่อยให้ผ่านเสมอ */
function cast(advisor: string[], goals: string[]) {
  const heard: string[] = [];
  const asked: string[] = [];
  const agent: Deps["agent"] = (o: AgentOptions) => {
    let judging = false; // คำถามซ้ำให้จบด้วย json ยังเป็นของผู้ตรวจเป้าหมาย
    return {
    busy: false,
    ask: async (text: string) => {
      o.onSession?.(`s-${o.role}`);
      if (o.role === "advisor") { heard.push(text); return advisor.shift() ?? done(); }
      if (o.role === "reviewer") {
        if (text.startsWith("ตรวจว่างาน")) { judging = true; asked.push(text); }
        if (!judging) return verdict(true, "เห็นไฟล์แล้ว");
        return goals.shift() ?? verdict(true, "ครบ");
      }
      writeFileSync(join(o.cwd, `${o.role}.txt`), o.role);
      return `เขียน ${o.role}.txt`;
    },
    say() {}, interrupt() {}, kill() {},
    } satisfies AgentLike;
  };
  const opened: string[] = [];
  const openPr = (async (ws, _t, title, body) => { await git.commit(ws, title, body); opened.push(body); return "https://example.com/pull/1"; }) as typeof git.openPr;
  return { heard, asked, opened, deps: { agent, openPr } };
}

test("a card that misses the goal plans another round and opens a PR when it passes", async () => {
  const { p, task } = setup();
  const c = cast([assign(), done(), assign()], [verdict(false, "ยังขาดไฟล์ที่สอง"), verdict(true, "ครบ")]);
  await new Flow(task, p, c.deps).start();
  expect(current(task.id)).toMatchObject({ status: "pr", loops: [{ pass: false, reason: "ยังขาดไฟล์ที่สอง" }, { pass: true }] });
  expect(c.asked[0]).toContain("ต้องมีสองไฟล์");
  expect(c.heard[2]).toContain("ยังขาดไฟล์ที่สอง");
  expect(c.heard[2]).toContain("1/5");
  expect(c.opened).toHaveLength(1);
  expect(c.opened[0]).toContain("### รอบที่ทำจนถึงเป้าหมาย");
  expect(c.opened[0]).toContain("ยังขาดไฟล์ที่สอง");
  expect(store.memory(p)).toContain("ยังขาดไฟล์ที่สอง");
});

test("an unreadable goal verdict is asked again once, then counts as a miss", async () => {
  const { p, task } = setup({ maxLoops: 1 });
  const c = cast([assign()], ["ไม่รู้", "ก็ยังไม่รู้"]);
  await new Flow(task, p, c.deps).start();
  expect(c.asked).toHaveLength(1);
  expect(current(task.id)).toMatchObject({ status: "escalated", loops: [{ pass: false, reason: "ผู้ตรวจไม่ได้ให้ผล" }] });
});

test("after maxLoops misses the card waits for a person", async () => {
  const { p, task } = setup({ maxLoops: 2 });
  const c = cast([assign(), done(), assign()], [verdict(false, "ขาด ก"), verdict(false, "ขาด ข")]);
  await new Flow(task, p, c.deps).start();
  expect(current(task.id).status).toBe("escalated");
  expect(current(task.id).reason).toContain("ขาด ข");
  expect(current(task.id).loops).toHaveLength(2);
  expect(exhausted(current(task.id))).toBe(true);
  expect(c.opened).toHaveLength(0);
});

test("a round that changes nothing stops the loop", async () => {
  const { p, task } = setup();
  const c = cast([assign(), done(), done()], [verdict(false, "ขาด ก"), verdict(false, "ขาด ก")]);
  await new Flow(task, p, c.deps).start();
  expect(current(task.id).status).toBe("escalated");
  expect(current(task.id).reason).toContain("ไม่มีอะไรเปลี่ยน");
  expect(current(task.id).loops).toHaveLength(2);
  expect(exhausted(current(task.id))).toBe(false);
  expect(c.opened).toHaveLength(0);
});

test("maxLoops 0 never calls the goal reviewer", async () => {
  const { p, task } = setup({ maxLoops: 0 });
  const c = cast([assign()], [verdict(false, "ไม่ควรถูกเรียก")]);
  await new Flow(task, p, c.deps).start();
  expect(c.asked).toHaveLength(0);
  expect(current(task.id).status).toBe("pr");
  expect(current(task.id).loops).toBeUndefined();
});

test("only AI cards in a worktree loop, and only unattended or as a goal", () => {
  const { task } = setup();
  expect(looping(task)).toBe(true);
  for (const patch of [{ auto: false }, { adopted: true }, { syncing: true }, { place: "folder" as const }])
    expect(looping({ ...task, ...patch })).toBe(false);
  store.saveConfig({ unattended: false });
  expect(looping(task)).toBe(false);
  expect(looping({ ...task, goal: true })).toBe(true);
});

test("the goal brief carries later instructions, and one clean round adds nothing to the PR", () => {
  const { task } = setup();
  const brief = goalBrief({ ...task, asked: ["ทำสีแดง", "เปลี่ยนเป็นสีฟ้า"] }, "ทำแล้ว");
  expect(brief.indexOf("ทำสีแดง")).toBeLessThan(brief.indexOf("เปลี่ยนเป็นสีฟ้า"));
  expect(brief).toContain('"pass"');
  expect(decisions({ ...task, loops: [{ pass: true, reason: "ครบ" }] })).toBe("");
  const long = decisions({ ...task, loops: [{ pass: false, reason: "ก".repeat(900) }] });
  expect(Math.max(...long.split("\n").map((l) => l.length))).toBeLessThanOrEqual(300);
});

test("retry skips an exhausted card, and a new message records it and starts the rounds over", async () => {
  const { p, task } = setup({ maxLoops: 1 });
  store.setAutoPick(p.id, false);
  store.updateTask(task.id, { status: "escalated", loops: [{ pass: false, reason: "ขาด" }] });
  const c = cast([block({ action: "escalate", reason: "พอ" })], []);
  const server = createServer({ port: 0, token: "t", deps: c.deps, list: async () => [] });
  try {
    await Bun.sleep(1500);
    expect(current(task.id).retries).toBeUndefined();
    expect(c.heard).toHaveLength(0);
    store.updateTask(task.id, { asked: ["1", "2", "3", "4", "5"] });
    const res = await fetch(`http://127.0.0.1:${server.port}/api/say`, {
      method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id, text: "เอาสีฟ้า" }),
    });
    expect(res.status).toBe(200);
    expect(current(task.id).asked).toEqual(["2", "3", "4", "5", "เอาสีฟ้า"]);
    expect(current(task.id).loops).toBeUndefined();
    await until(() => c.heard.length > 0);
  } finally {
    server.stop();
  }
});

test("a limit while the next round is being planned keeps what is still missing", async () => {
  const { p, task } = setup();
  const c = cast([assign(), done(), assign()], [verdict(false, "ยังขาดไฟล์ที่สอง"), verdict(true, "ครบ")]);
  let limited = false;
  const agent: Deps["agent"] = (o) => {
    const a = c.deps.agent(o);
    return { ...a, ask: async (text: string) => {
      if (o.role === "advisor" && !limited && text.includes("ยังขาดไฟล์ที่สอง")) { limited = true; throw new RateLimited(Date.now() + 1000); }
      return a.ask(text);
    } };
  };
  await new Flow(task, p, { ...c.deps, agent }).start();
  expect(current(task.id).followup).toMatchObject({ resume: true });
  await new Flow(current(task.id), p, c.deps).start();
  expect(c.heard[2]).toContain("ยังขาดไฟล์ที่สอง");
  expect(c.heard[2]).toContain("1/5");
  expect(current(task.id)).toMatchObject({ status: "pr", loops: [{ pass: false, steps: 1 }, { pass: true }] });
});

test("resuming after the next round was assigned does not ask to plan it again", async () => {
  const { p, task } = setup();
  const c = cast([assign(), done(), assign()], [verdict(false, "ยังขาดไฟล์ที่สอง"), verdict(true, "ครบ")]);
  let limited = false;
  const agent: Deps["agent"] = (o) => {
    const a = c.deps.agent(o);
    return { ...a, ask: async (text: string) => {
      if (o.role === "w2" && !limited) { limited = true; throw new RateLimited(Date.now() + 1000); }
      return a.ask(text);
    } };
  };
  await new Flow(task, p, { ...c.deps, agent }).start();
  await new Flow(current(task.id), p, c.deps).start();
  expect(c.heard[3]).toContain("งานย่อยเสร็จและรวมแล้ว");
  expect(current(task.id).status).toBe("pr");
});

test("files left by the check commands are not progress", async () => {
  const { p, task } = setup();
  const two = block({ action: "assign", checks: ["mktemp stamp.XXXXXX"], tasks: [
    { id: "1", title: "ก", accept: "มีไฟล์", instructions: "ทำ" },
    { id: "2", title: "ข", accept: "มีไฟล์", instructions: "ทำ", after: ["1"] },
  ] });
  const c = cast([two, done(), done()], [verdict(false, "ขาด ก"), verdict(false, "ขาด ก")]);
  await new Flow(task, p, c.deps).start();
  expect(current(task.id).reason).toContain("ไม่มีอะไรเปลี่ยน");
  expect(current(task.id).loops).toHaveLength(2);
});

import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentLike, AgentOptions } from "../src/agent";
import * as git from "../src/git";
import { Run, type Deps } from "../src/runner";
import * as store from "../src/store";
import { parseVerdict } from "../src/verdict";
import { sandbox, sh } from "./fixtures";

const block = (v: object) => "ผลตรวจ\n```json\n" + JSON.stringify(v) + "\n```";

function fake(script: (o: AgentOptions, text: string) => Promise<string> | string): Deps["agent"] {
  return (o) => ({ busy: false, ask: async (t) => script(o, t), say() {}, interrupt() {}, kill() {} }) satisfies AgentLike;
}
function setup() {
  const s = sandbox();
  const p = store.addProject(s.repo);
  return { ...s, p, task: store.addTask(p, { title: "sum ผิด", source: "web" }) };
}

test("parseVerdict takes the last json block and rejects incomplete ones", () => {
  expect(parseVerdict(block({ action: "escalate", reason: "x" }))).toEqual({ action: "escalate", reason: "x" });
  expect(parseVerdict(block({ action: "done", title: "t" }))).toBeNull();
  expect(parseVerdict("ไม่มี json")).toBeNull();
});

test("dispatch then done commits and pushes the task branch only", async () => {
  const { p, task, remote, repo } = setup();
  const replies = [block({ action: "dispatch", instructions: "แก้ sum" }), block({ action: "done", title: "fix: sum", summary: "ใช้ +" })];
  const run = new Run(task, p, {
    agent: fake((o) => {
      if (o.role === "orchestrator") return replies.shift()!;
      writeFileSync(join(o.cwd, "sum.js"), "export const sum = (a, b) => a + b;\n");
      return "แก้แล้ว";
    }),
    // ไม่มี GitHub ในเทสต์: push จริงไป bare remote แล้วจำลองเฉพาะ gh
    openPr: async (ws, t, title, body) => {
      await git.openPr(ws, t, title, body).catch((e) => { if (!/^gh /.test(e.message)) throw e; });
      return "https://example.com/pull/1";
    },
  });
  await run.start();
  expect(store.findTask(task.id)).toMatchObject({ status: "pr", round: 1, prUrl: "https://example.com/pull/1" });
  expect(sh(remote, "git", "show", `stili/${task.id}:sum.js`)).toContain("a + b");
  expect(sh(remote, "git", "show", "main:sum.js")).toContain("a - b");
  expect(sh(repo, "git", "status", "--porcelain")).toBe("");
  expect(store.memory(p)).toContain("sum ผิด");
});

test("escalates after the round limit", async () => {
  const { p, task } = setup();
  const run = new Run(task, p, { agent: fake((o) => (o.role === "orchestrator" ? block({ action: "dispatch", instructions: "อีกที" }) : "ไม่ผ่าน")) });
  await run.start();
  expect(store.findTask(task.id)).toMatchObject({ status: "escalated", round: 3 });
});

test("done without any change escalates instead of opening a PR", async () => {
  const { p, task } = setup();
  await new Run(task, p, { agent: fake(() => block({ action: "done", title: "t", summary: "s" })) }).start();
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
  const done = run.start();
  while (!run.questions.length) await Bun.sleep(10);
  expect(run.states().orchestrator).toBe("waiting");
  run.answer(run.questions[0]!.id, { allow: false, message: "ห้าม" });
  await done;
  expect(reply).toEqual({ behavior: "deny", message: "ห้าม" });
});

test("stop ends the task as stopped", async () => {
  const { p, task } = setup();
  const run = new Run(task, p, { agent: fake(async (o) => { await o.onTool({ tool: "AskUserQuestion", input: {} }); throw new Error("killed"); }) });
  const done = run.start();
  while (!run.questions.length) await Bun.sleep(10);
  run.stop();
  await done;
  expect(store.findTask(task.id)!.status).toBe("stopped");
});

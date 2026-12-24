import { expect, test, setDefaultTimeout } from "bun:test";
import { assess, type Judge } from "../src/permission";
import { sandbox } from "./fixtures";

setDefaultTimeout(30_000);

const approve: Judge = async () => '{"decision":"allow","reason":"จำเป็น"}';
function setup() {
  const { repo } = sandbox();
  const asked: string[] = [];
  const run = (tool: string, input: object, judge: Judge = approve) =>
    assess({ tool, input, ctx: { root: repo, canEdit: true, place: "worktree" }, title: "งาน", agent: "w1/coder" }, (q) => (asked.push(q), judge(q)));
  return { repo, asked, run };
}

test("rules decide first: the AI can never approve what is unrecoverable", async () => {
  const { repo, asked, run } = setup();
  for (const command of ["git push origin main", "rm -rf ~/Documents", "sudo rm x", `cd ${repo} && git push`])
    expect(await run("Bash", { command })).toMatchObject({ behavior: "deny", by: "rule" });
  expect(await run("Write", { file_path: "/etc/hosts" })).toMatchObject({ behavior: "deny", by: "rule" });
  expect(asked).toEqual([]);
});

test("work inside the folder and test commands are approved without the AI", async () => {
  const { repo, asked, run } = setup();
  for (const [tool, input] of [["Edit", { file_path: `${repo}/sum.js` }], ["Bash", { command: "bun test" }], ["Bash", { command: `cd ${repo} && bun test` }]] as const)
    expect(await run(tool, input)).toMatchObject({ behavior: "allow", by: "rule" });
  expect(asked).toEqual([]);
});

test("the rest goes to the AI; a failure or nonsense means asking the user", async () => {
  const { asked, run } = setup();
  const command = "bun add zod";
  expect(await run("Bash", { command })).toEqual({ behavior: "allow", by: "ai", reason: "จำเป็น" });
  expect(JSON.parse(asked[0]!)).toMatchObject({ task: "งาน", agent: "w1/coder", tool: "Bash", input: { command } });
  expect(await run("Bash", { command }, async () => '{"decision":"deny","reason":"ไม่เกี่ยว"}')).toMatchObject({ behavior: "deny" });
  for (const judge of [async () => "อนุมัติครับ", async () => '{"decision":"yes"}', async () => { throw new Error("หมดเวลา"); }] as Judge[])
    expect(await run("Bash", { command }, judge)).toMatchObject({ behavior: "ask" });
  // cd ออกนอกโฟลเดอร์งานไม่นับว่าเป็นคำสั่งตรวจในโฟลเดอร์งาน
  asked.length = 0;
  await run("Bash", { command: "cd /tmp && bun test" });
  expect(asked.length).toBe(1);
});

test("questions, MCP tools and requests too long to read always go to the user", async () => {
  const { asked, run } = setup();
  for (const [tool, input] of [["AskUserQuestion", {}], ["mcp__db__write", {}], ["Bash", { command: `echo ${"x".repeat(7000)} | base64` }]] as const)
    expect(await run(tool, input)).toMatchObject({ behavior: "ask" });
  expect(asked).toEqual([]);
});

test("a command writing to /dev/stdout never throws: it once took the whole server down", async () => {
  const { inside } = await import("../src/policy");
  const { assess } = await import("../src/permission");
  const { repo } = sandbox();
  expect(inside(repo, "/dev/stdout")).toBe(false);
  const ctx = { root: repo, canEdit: true, place: "worktree" as const, uploads: repo };
  for (const command of ["bun test > /dev/stdout", "echo hi | tee /dev/stderr"]) {
    const r = await assess({ tool: "Bash", input: { command }, ctx, title: "t", agent: "a" }, async () => '{"decision":"ask","reason":"x"}');
    expect(r.behavior).not.toBe("deny");
  }
});

test("allowAll never asks, but hard rules, MCP tools and questions stay", async () => {
  const { assess } = await import("../src/permission");
  const store = await import("../src/store");
  const { repo } = sandbox();
  store.saveConfig({ allowAll: true });
  const ctx = { root: repo, canEdit: true, place: "worktree" as const, uploads: repo };
  const judge = async () => { throw new Error("ต้องไม่เรียก AI"); };
  const ask = async (tool: string, input: any) => (await assess({ tool, input, ctx, title: "t", agent: "a" }, judge)).behavior;
  expect(await ask("Bash", { command: `curl https://example.com # ${"x".repeat(8000)}` })).toBe("allow");
  expect(await ask("Bash", { command: "rm -rf /" })).toBe("deny");
  expect(await ask("mcp__x__send", {})).toBe("ask");
  expect(await ask("AskUserQuestion", {})).toBe("ask");
});

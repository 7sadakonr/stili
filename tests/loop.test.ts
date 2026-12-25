// loop จนถึงเป้าหมาย ส่วนที่ทำงานกับ claude ใน terminal อยู่ใน server.test
import { expect, test, setDefaultTimeout } from "bun:test";
import { decisions } from "../src/batch";
import { goalBrief, looping } from "../src/loop";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { autoTeam } from "../src/teams";
import { block, listed, sandbox, terminal } from "./fixtures";

setDefaultTimeout(30_000);

const until = async (f: () => unknown) => { for (let i = 0; i < 500 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };
const current = (id: string) => store.findTask(id)!;

function setup(config: Partial<store.Config> = {}) {
  const s = sandbox();
  store.saveConfig({ unattended: true, ...config });
  const p = store.addProject(s.repo);
  return { ...s, p, task: store.addTask(p, { title: "เพิ่มไฟล์", body: "ต้องมีสองไฟล์", source: "web", team: autoTeam(), auto: true }) };
}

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
  const { p, repo, task } = setup({ maxLoops: 1 });
  store.setAutoPick(p.id, false);
  store.updateTask(task.id, { status: "escalated", loops: [{ pass: false, reason: "ขาด" }] });
  const server = createServer({ port: 0, token: "t", list: async () => listed(repo, "cli1"), idleMs: 0 });
  const claude = terminal(server.port, repo, () => block({ action: "escalate", reason: "พอ" }));
  try {
    await Bun.sleep(1500);
    expect(current(task.id).retries).toBeUndefined();
    expect(claude.heard).toHaveLength(0);
    store.updateTask(task.id, { asked: ["1", "2", "3", "4", "5"] });
    const res = await fetch(`http://127.0.0.1:${server.port}/api/say`, {
      method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id, text: "เอาสีฟ้า" }),
    });
    expect(res.status).toBe(200);
    expect(current(task.id).asked).toEqual(["2", "3", "4", "5", "เอาสีฟ้า"]);
    expect(current(task.id).loops).toBeUndefined();
    await until(() => claude.heard.length > 0);
  } finally {
    server.stop();
  }
});

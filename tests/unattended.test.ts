import { expect, test } from "bun:test";
import * as store from "../src/store";
import { assess } from "../src/permission";
import { decisions } from "../src/batch";
import { autoTeam } from "../src/teams";
import { createServer } from "../src/server";
import { sandbox } from "./fixtures";

const block = (v: object) => "```json\n" + JSON.stringify(v) + "\n```";
const until = async (f: () => unknown) => { for (let i = 0; i < 500 && !(await f()); i++) await Bun.sleep(20); expect(await f()).toBeTruthy(); };

test("with nobody watching, a request that needs a person is refused instead of waiting", async () => {
  const { repo } = sandbox();
  const ctx = { root: repo, canEdit: true, place: "worktree" as const, uploads: repo };
  const ask = (tool: string) => assess({ tool, input: {}, ctx, title: "t", agent: "a" }, async () => "");
  expect((await ask("AskUserQuestion")).behavior).toBe("ask");
  store.saveConfig({ unattended: true });
  expect((await ask("AskUserQuestion")).reason).toContain("ตัดสินใจเอง");
  expect((await ask("mcp__x__send")).behavior).toBe("deny");
});

async function board(unattended: boolean) {
  const s = sandbox();
  store.saveConfig({ unattended });
  const p = store.addProject(s.repo);
  store.setAutoPick(p.id, false);
  const heard: string[] = [];
  const agent = () => ({
    busy: false,
    ask: async (text: string) => { heard.push(text); return block({ action: "escalate", reason: "ไม่รู้ว่าใช้สีอะไร" }); },
    say() {}, interrupt() {}, kill() {},
  });
  const server = createServer({ port: 0, token: "t", deps: { agent }, list: async () => [] });
  const task = store.addTask(p, { title: "ทาสี", source: "web", team: autoTeam(), auto: true });
  return { server, task, heard, now: () => store.findTask(task.id)! };
}

test("a stuck card is retried twice on its own, then left for a person", async () => {
  const b = await board(true);
  try {
    await until(() => b.now().status === "escalated" && b.now().retries === 2);
    await Bun.sleep(1500);
    expect(b.now()).toMatchObject({ status: "escalated", retries: 2 });
    expect(b.heard.length).toBe(3);
    expect(b.heard[1]).toContain("ห้ามถามกลับ");
    expect(decisions(b.now())).toContain("ไม่รู้ว่าใช้สีอะไร");
  } finally {
    b.server.stop();
  }
}, 30_000);

test("with someone watching, a stuck card waits", async () => {
  const b = await board(false);
  try {
    await until(() => b.now().status === "escalated");
    await Bun.sleep(1500);
    expect(b.heard.length).toBe(1);
    expect(b.now().retries).toBeUndefined();
  } finally {
    b.server.stop();
  }
}, 30_000);

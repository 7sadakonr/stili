import { expect, test, setDefaultTimeout } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentOptions } from "../src/agent";
import * as git from "../src/git";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { autoTeam } from "../src/teams";
import { sandbox, sh } from "./fixtures";

setDefaultTimeout(30_000);

const block = (v: object) => "```json\n" + JSON.stringify(v) + "\n```";
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(20); };
const lines = (a: string, b = "two") => `${a}\n${"-\n".repeat(5)}${b}\n`;

/** การ์ดที่เปิด PR ไว้แล้ว โดยแก้ไฟล์ตามที่กำหนด */
async function prCard(p: store.Project, title: string, file: string, content: string, extra: Partial<store.Task> = {}) {
  // backlog: server ที่เปิดอยู่ต้องไม่หยิบไปรันก่อนตั้งเป็น pr
  const task = store.addTask(p, { title, source: "web", team: autoTeam(), auto: true, backlog: true });
  const ws = await git.prepare(p, task);
  writeFileSync(join(ws.dir, file), content);
  await git.commit(ws, title, title);
  sh(ws.dir, "git", "push", "-q", "origin", ws.branch!);
  return store.updateTask(task.id, { status: "pr", prUrl: `https://pr/${task.id}`, ws, ...extra });
}

async function setup(worker: (o: AgentOptions) => void = () => {}) {
  const s = sandbox();
  writeFileSync(join(s.repo, "cart.txt"), lines("one"));
  sh(s.repo, "git", "add", "-A");
  sh(s.repo, "git", "commit", "-qm", "cart", "-m", "Co-Authored-By: Claude <noreply@anthropic.com>");
  sh(s.repo, "git", "push", "-q", "origin", "main");
  const p = store.addProject(s.repo);
  const merged = new Set<string>();
  const heard: string[] = [];
  let turns = 0;
  const agent = (o: AgentOptions) => ({
    busy: false, say() {}, interrupt() {}, kill() {},
    ask: async (text: string) => {
      o.onSession?.(`s-${o.role}`);
      if (o.role === "advisor") {
        heard.push(text);
        return block(turns++ % 2 === 0
          ? { action: "assign", tasks: [{ id: "1", title: "แก้ conflict", accept: "ไม่มี marker", instructions: "แก้" }] }
          : { action: "done", title: "แก้ conflict", summary: "รวมแล้ว" });
      }
      if (o.role === "reviewer") return block({ pass: true, reason: "ok" });
      worker(o);
      return "เสร็จ";
    },
  });
  const app = createServer({ port: 0, token: "t", list: async () => [], deps: { agent, merged: async (_p, t) => (merged.has(t.id) ? "merged" : "open") } });
  /** ผู้ใช้กด merge PR ใน GitHub */
  const mergePr = (t: store.Task) => {
    sh(s.repo, "git", "merge", "-q", "--no-ff", "--no-edit", t.ws!.branch!);
    sh(s.repo, "git", "push", "-q", "origin", "main");
    merged.add(t.id);
  };
  const state = async () => (await (await fetch(`http://127.0.0.1:${app.port}/api/state`, { headers: { authorization: "Bearer t" } })).json()) as any;
  const remote = (...args: string[]) => sh(s.remote, "git", ...args);
  return { ...s, p, app, state, mergePr, remote, heard };
}
const current = (t: store.Task) => store.findTask(t.id)!;

test("open PRs get the new main: clean ones are pushed, clashing ones are fixed by an agent, without rewriting history", async () => {
  const t = await setup((o) => writeFileSync(join(o.cwd, "cart.txt"), lines("A and B")));
  try {
    const a = await prCard(t.p, "A", "cart.txt", lines("A"));
    const b = await prCard(t.p, "B", "cart.txt", lines("B"));
    const c = await prCard(t.p, "C", "other.txt", "c\n");
    await t.app.sweep();
    const info = Object.fromEntries((await t.state()).tasks.map((x: any) => [x.title, x.pr]));
    expect(info.A.clash).toEqual([{ key: store.taskKey(t.p, b), files: ["cart.txt"] }]);
    expect([info.C.order, info.A.order, info.B.order]).toEqual([1, 2, 3]);

    const before: Record<string, string> = { B: t.remote("rev-parse", b.ws!.branch!), C: t.remote("rev-parse", c.ws!.branch!) };
    const old = (card: store.Task) => before[card.title]!;
    t.mergePr(a);
    // commit ติดลายเซ็นที่เข้า main หลังการ์ดแตกออกไปแล้ว
    sh(t.repo, "git", "commit", "-q", "--allow-empty", "-m", "อื่น", "-m", "Co-Authored-By: Claude <noreply@anthropic.com>");
    sh(t.repo, "git", "push", "-q", "origin", "main");
    const main = t.remote("rev-parse", "main");
    await t.app.sweep();
    await until(() => current(b).status === "pr" && current(c).status === "pr" && !current(b).syncing);
    expect(current(a).status).toBe("closed");
    for (const card of [b, c]) {
      const head = t.remote("rev-parse", card.ws!.branch!);
      // ต่อยอดจากของเดิมและมี main ใหม่ โดย commit บน main ไม่ถูกเขียนใหม่
      t.remote("merge-base", "--is-ancestor", old(card), head);
      t.remote("merge-base", "--is-ancestor", main, head);
      expect(current(card).ws!.from).toBe(main);
    }
    expect(t.remote("show", `${b.ws!.branch}:cart.txt`)).toBe(lines("A and B").trim());
    expect(current(b).syncing).toBe(false);
    expect(t.remote("log", "--format=%B", `${old(b)}..${b.ws!.branch}`)).not.toContain("# Conflicts");
    expect(t.heard[0]).toContain("cart.txt");
    // agent รู้ว่าการ์ดอื่นกำลังแก้อะไร
    expect(t.heard[0]).toContain("other.txt");
    // การ์ดที่ไม่ชนไม่เรียก agent
    expect(current(c).sessions).toEqual({});
  } finally {
    t.app.stop();
  }
}, 30_000);

test("a failing check after merging sends the card back, and a switched-off project is left alone", async () => {
  const t = await setup((o) => writeFileSync(join(o.cwd, "cart.txt"), lines("one", "fixed")));
  try {
    const a = await prCard(t.p, "A", "need.txt", "x\n");
    // ผ่านก่อนรวม ล้มเมื่อมีไฟล์ของ A เว้นแต่จะแก้ cart.txt
    const b = await prCard(t.p, "B", "other.txt", "y\n", { checks: ["test ! -f need.txt || grep -q fixed cart.txt"] });
    store.setKeepUp(t.p.id, false);
    const old = t.remote("rev-parse", b.ws!.branch!);
    t.mergePr(a);
    await t.app.sweep();
    expect(t.remote("rev-parse", b.ws!.branch!)).toBe(old);
    store.setKeepUp(t.p.id, true);
    await t.app.sweep();
    await until(() => t.heard.length > 0 && current(b).status === "pr" && !current(b).syncing);
    expect(t.heard[0]).toContain("คำสั่งตรวจ");
    expect(t.remote("show", `${b.ws!.branch}:cart.txt`)).toContain("fixed");
  } finally {
    t.app.stop();
  }
}, 30_000);

test("conflict markers are never committed, and a failed fix is not retried or thrown away", async () => {
  const t = await setup();
  try {
    const a = await prCard(t.p, "A", "cart.txt", lines("A"));
    const b = await prCard(t.p, "B", "cart.txt", lines("B"));
    const old = t.remote("rev-parse", b.ws!.branch!);
    t.mergePr(a);
    // agent ไม่แก้อะไรเลย
    await t.app.sweep();
    await until(() => current(b).status === "escalated");
    expect(current(b).reason).toContain("conflict");
    expect(t.remote("rev-parse", b.ws!.branch!)).toBe(old);
    const asked = t.heard.length;
    await t.app.sweep();
    await Bun.sleep(1200);
    expect(t.heard.length).toBe(asked);
    expect(current(b).status).toBe("escalated");
    expect(readFileSync(join(b.ws!.dir, "cart.txt"), "utf8")).toContain("<<<<<<<");
  } finally {
    t.app.stop();
  }
}, 30_000);

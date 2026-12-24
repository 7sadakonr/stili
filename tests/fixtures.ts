import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sh = (cwd: string, ...cmd: string[]) => {
  // cwd ว่างจะกลายเป็นโฟลเดอร์ของ repo จริงที่รันเทสต์อยู่ เคยมี commit หลุดเข้าไปแบบนั้น
  if (!cwd) throw new Error("sh: ไม่ได้ระบุโฟลเดอร์");
  const r = Bun.spawnSync(cmd, { cwd });
  if (!r.success) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};

/** repo ชั่วคราวพร้อม bare remote และ STILI_HOME แยก */
// STILI_HOME ใช้ร่วมทั้งโปรเซส เทสต์ที่ timeout แล้วยังรันต่อจะไปเจอ home ของเทสต์ถัดไป
// ไฟล์ที่ใช้ sandbox จึงต้องตั้ง setDefaultTimeout(30_000)
export function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "stili-"));
  process.env.STILI_HOME = join(root, "home");
  // เทสต์ต้องไม่เรียก claude จริง
  process.env.STILI_CLAUDE ??= "false";
  const repo = join(root, "repo"), remote = join(root, "remote.git");
  sh(root, "git", "init", "-q", "--bare", remote);
  sh(root, "git", "init", "-q", "-b", "main", repo);
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(repo, "git", "config", k!, v!);
  writeFileSync(join(repo, "sum.js"), "export const sum = (a, b) => a - b;\n");
  writeFileSync(join(repo, "sum.test.js"), 'import { expect, test } from "bun:test";\nimport { sum } from "./sum.js";\ntest("sum", () => expect(sum(2, 3)).toBe(5));\n');
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-qm", "init");
  sh(repo, "git", "remote", "add", "origin", remote);
  sh(repo, "git", "push", "-q", "origin", "main");
  // ปิดค่าเริ่มต้นแบบทำเอง เทสต์ของโหมดนั้นเปิดเอง (tests/batch, tests/unattended, tests/terminal)
  mkdirSync(process.env.STILI_HOME, { recursive: true });
  writeFileSync(join(process.env.STILI_HOME, "config.json"), '{"batching":false,"allowAll":false,"unattended":false,"stallMinutes":0,"minFreeGb":0}');
  return { root, repo, remote };
}

/** รายการจาก `claude agents` ของ session ที่เปิดในโฟลเดอร์ */
export const listed = (cwd: string, ...ids: string[]) =>
  ids.map((sessionId, i) => ({ sessionId, cwd, pid: i + 1, kind: "interactive", status: "idle" }));

export const block = (v: object) => "```json\n" + JSON.stringify(v) + "\n```";
export const done = (extra: object = {}) => block({ action: "done", title: "feat: เสร็จ", summary: "ทำแล้ว", ...extra });

/** ตอบคำสั่งงาน คืน undefined คือยังทำไม่จบ */
export type Reply = (message: string, dir: string) => string | undefined | void | Promise<string | undefined | void>;

/** claude จำลองใน terminal: รอรับงาน ทำตาม reply แล้วจบรอบด้วยคำตอบนั้น */
export function terminal(port: number, repo: string, reply: Reply, { sid = "cli1", token = "t" } = {}) {
  const base = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = async (path: string, body: object) => (await (await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) })).json()) as any;
  const hook = async (hook_event_name: string, extra: object = {}) =>
    (await post("/api/hook", { hook_event_name, session_id: sid, cwd: repo, ...extra })).output;
  const heard: string[] = [];
  const dirs: string[] = [];
  let open = true;
  void (async () => {
    // หน้าเว็บที่เปิดใหม่ทำให้ server อ่านรายชื่อ session
    const page = new AbortController();
    await fetch(`${base}/api/stream`, { headers, signal: page.signal });
    page.abort();
    while (open) {
      const r = await post("/api/wake", { session_id: sid, cwd: repo });
      if (!open) break;
      if (!r.message) {
        if (r.done) await Bun.sleep(20);
        continue;
      }
      const dir = /ในโฟลเดอร์ (\S+) เท่านั้น/.exec(r.message)?.[1] ?? repo;
      heard.push(r.message);
      dirs.push(dir);
      const answer = await reply(r.message, dir);
      if (typeof answer === "string") await hook("Stop", { last_assistant_message: answer, background_tasks: [] });
    }
  })().catch(() => {});
  return { heard, dirs, hook, close: () => { open = false; return hook("SessionEnd"); } };
}

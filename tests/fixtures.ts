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
  // รันเทสต์ในแท็บ Arctri ได้โดยไม่ไปแตะ Arctri จริง
  for (const k of Object.keys(process.env)) if (k.startsWith("ARCTRI_")) delete process.env[k];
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
  // เทสต์ส่วนใหญ่ตรวจโหมด PR แยก tests/batch เปิดโหมดรวมเอง
  mkdirSync(process.env.STILI_HOME, { recursive: true });
  writeFileSync(join(process.env.STILI_HOME, "config.json"), '{"batching":false}');
  // เทสต์ส่วนใหญ่ตรวจโหมด PR แยก เทสต์ของ branch รวมเปิดเอง
  mkdirSync(process.env.STILI_HOME, { recursive: true });
  writeFileSync(join(process.env.STILI_HOME, "config.json"), '{"batching":false}');
  return { root, repo, remote };
}

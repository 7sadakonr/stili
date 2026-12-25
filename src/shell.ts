// คำสั่ง shell และ process claude ที่ stili เรียกเอง (ตรวจงาน, ถามรายชื่อ session, Permission agent)
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenBatchPr } from "./batch";
import type * as git from "./git";
import type { Judge } from "./permission";
import { account } from "./store";

export interface Deps {
  prepare: typeof git.prepare;
  openPr: typeof git.openPr;
  merged: typeof git.merged;
  openBatchPr?: OpenBatchPr;
  /** model ที่ Permission agent ใช้ ไม่ระบุ = claude จริง */
  judge?: Judge;
}

const CHECK_TIMEOUT_MS = 10 * 60_000;
export const CONTINUE = "งานถูกพักไป (terminal ถูกปิดหรือถูกหยุด) ตอนนี้ทำต่อได้ ทำงานต่อจากที่ค้างไว้";

// ตัดตัวแปรของ session แม่ออก แต่คง CLAUDE_CONFIG_DIR ไว้เพื่อใช้ login เดิม
// ถ้าตั้ง claudeConfigDir ใน config.json จะใช้บัญชีนั้นแทน
export function childEnv(): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k, v]) => v !== undefined && k !== "CLAUDECODE" && !k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_JOB_DIR",
    ),
  ) as Record<string, string>;
  env.STILI_AGENT = "1"; // hook ของ plugin stili จะไม่ทำงานซ้อนกับ agent ของ stili เอง
  const dir = account();
  // ชี้ ~/.claude ตรง ๆ ทำให้ claude หา login ไม่เจอ บัญชีธรรมดาจึงต้องไม่ตั้งตัวแปรนี้
  if (dir === "") delete env.CLAUDE_CONFIG_DIR;
  else if (dir) env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

export async function runShell(command: string, dir: string, id: string, running?: Set<ReturnType<typeof Bun.spawn>>): Promise<{ ok: boolean; output: string }> {
  const file = join(tmpdir(), `stili-check-${id}.log`);
  const out = Bun.file(file);
  await Bun.write(out, "");
  const p = Bun.spawn(["sh", "-c", `{ ${command}\n} 2>&1`], {
    cwd: dir, env: childEnv(), stdin: "ignore", stdout: out, stderr: "ignore", timeout: CHECK_TIMEOUT_MS,
  });
  running?.add(p);
  const code = await p.exited;
  running?.delete(p);
  const output = readFileSync(file, "utf8").slice(-2000);
  rmSync(file, { force: true });
  return { ok: code === 0, output };
}

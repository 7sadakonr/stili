import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve, sep, basename, join, relative } from "node:path";
import type { Place } from "./store";

export type Decision = "allow" | "ask" | "deny";

// ตาม symlink ของส่วนที่มีอยู่จริง กันการชี้ออกนอกโฟลเดอร์งาน
function real(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(real(parent), basename(path));
}
export function inside(root: string, path: string): boolean {
  const r = real(resolve(root));
  const t = real(resolve(root, path));
  return t === r || t.startsWith(r + sep);
}

const SAFE: RegExp[] = [
  /^(ls|cat|head|tail|wc|grep|pwd|echo|true)( |$)/,
  /^rg (?!.*--pre)/,
  /^find (?!.*-(exec|execdir|delete|ok|okdir|fprint|fls))/,
  /^git (status|diff|log|show|add|commit|ls-files|grep|blame)( |$)(?!.*(--output|--no-index|--ext-diff|--open-files-in-pager|(^| )-O))/,
  /^git branch( --show-current)?$/,
  /^(bun|npm|pnpm|yarn) (run )?(test|lint|typecheck|build)([ :]|$)/,
  /^(pytest|python3? -m pytest|go test|cargo test|node --test|tsc --noEmit|npx tsc --noEmit)( |$)/,
];

export function safeCommand(command: string, place: Place = "worktree"): boolean {
  const cmd = command.replace(/ 2>&1/g, "");
  if (/[`<>\n\r\\]|\$[({A-Za-z_]/.test(cmd)) return false;
  if (/(^|[^&])&([^&]|$)/.test(cmd)) return false;
  return cmd.split(/&&|\|\||;|\|/).every((part) => {
    const s = part.trim().replace(/["']/g, "");
    if (/(^|[ =:{,]|(^| )-[A-Za-z])(\/|~)|\.\.|\.[?*[{]/.test(s)) return false; // path นอกโฟลเดอร์งาน
    // ในโฟลเดอร์จริง index และประวัติเป็นของผู้ใช้
    if (place === "folder" && /^git (add|commit)( |$)/.test(s)) return false;
    return SAFE.some((re) => re.test(s));
  });
}

export function decide(tool: string, input: any, ctx: { root: string; canEdit: boolean; place: Place }): Decision {
  if (tool === "AskUserQuestion") return "ask";
  if (tool === "Bash") return safeCommand(String(input?.command ?? ""), ctx.place) ? "allow" : "ask";
  const path: unknown = input?.file_path ?? input?.notebook_path ?? input?.path;
  if (tool === "Read" || tool === "Grep" || tool === "Glob")
    return path === undefined || inside(ctx.root, String(path)) ? "allow" : "ask";
  if (tool === "Edit" || tool === "Write" || tool === "NotebookEdit") {
    if (!ctx.canEdit) return "deny";
    if (typeof path !== "string" || !inside(ctx.root, path)) return "ask";
    // เทียบจาก root ของงาน เพราะ worktree เองอยู่ใต้ .stili
    const rel = relative(real(resolve(ctx.root)), real(resolve(ctx.root, path)));
    return /(^|\/)(\.git|\.claude|\.stili)(\/|$)/.test(rel) ? "ask" : "allow";
  }
  return "ask";
}

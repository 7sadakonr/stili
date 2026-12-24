// รายการสิ่งที่กู้ไม่ได้ ใช้ตอน allow all เป็นการตรวจข้อความคำสั่ง ไม่ใช่ sandbox
import { existsSync } from "node:fs";
import { resolve, relative } from "node:path";
import { inside } from "./policy";
import type { Place } from "./store";

export interface GuardContext { root: string; place: Place }

/** แยกเป็นคำสั่งย่อยและคำ โดยข้อความในเครื่องหมายคำพูดยังเป็นคำเดียว */
function split(command: string): string[][] {
  const parts: string[][] = [[]];
  let word = "", has = false, quote = "";
  const push = () => { if (has) parts.at(-1)!.push(word); word = ""; has = false; };
  const next = () => { push(); if (parts.at(-1)!.length) parts.push([]); };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += c;
    } else if (c === "'" || c === '"') { quote = c; has = true; }
    else if (c === "\\" && i + 1 < command.length) { if (command[++i] !== "\n") { word += command[i]; has = true; } }
    else if (c === ">") {
      if (/^[0-9&]$/.test(word)) { word = ""; has = false; }
      push();
      if (command[i + 1] === ">" || command[i + 1] === "|") i++;
      if (command[i + 1] === "&") { i++; while (/[0-9-]/.test(command[i + 1] ?? "")) i++; }
      else parts.at(-1)!.push(">");
    } else if (";|&\n()`".includes(c)) next();
    else if (/\s/.test(c)) push();
    else { word += c; has = true; }
  }
  push();
  return parts.filter((p) => p.length);
}

/** คำสั่งใน $( ) และ ` ` ที่ซ่อนอยู่ในเครื่องหมายคำพูดคู่ */
const substitutions = (s: string) => [...s.matchAll(/\$\(([^()]*(?:\([^()]*\)[^()]*)*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? "");

const has = (args: string[], ...flags: string[]) => args.some((a) => flags.includes(a));
/** flag สั้นที่รวมกันได้ เช่น -fd */
const short = (args: string[], letter: string) => args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter));

function git(args: string[], ctx: GuardContext, cwd: string): string | null {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += ["-C", "-c", "--git-dir", "--work-tree"].includes(args[i]!) ? 2 : 1;
  const [sub, ...rest] = args.slice(i);
  if (sub === "push") return "git push (stili เป็นคน push เอง)";
  if (sub === "branch" && (short(rest, "D") || (has(rest, "-d", "--delete") && has(rest, "-f", "--force")))) return "ลบ branch แบบบังคับ";
  if (sub === "stash" && (rest[0] === "drop" || rest[0] === "clear")) return "ลบ stash";
  if (sub === "worktree" && rest[0] === "remove") return "ลบ worktree";
  if (sub === "filter-branch" || (sub === "reflog" && (rest[0] === "expire" || rest[0] === "delete")) || (sub === "update-ref" && has(rest, "-d")))
    return "เขียนประวัติ git ใหม่";
  if (ctx.place !== "folder") return null;
  // ในโฟลเดอร์จริง งานที่ยังไม่ commit เป็นของผู้ใช้
  if (sub === "reset" && has(rest, "--hard", "--merge", "--keep")) return "git reset ที่ทิ้งงานค้าง";
  if (sub === "clean" && (short(rest, "f") || has(rest, "--force"))) return "git clean ลบไฟล์ที่ยังไม่ commit";
  if (sub === "restore" && !(has(rest, "--staged", "-S") && !has(rest, "--worktree", "-W"))) return "git restore ทิ้งการแก้ค้าง";
  if (sub === "switch" && has(rest, "-f", "--force", "--discard-changes")) return "git switch ทิ้งการแก้ค้าง";
  if (sub === "checkout" && (has(rest, "--", ".", "-f", "--force") || rest.some((a) => !a.startsWith("-") && existsSync(resolve(cwd, a)))))
    return "git checkout ทิ้งการแก้ค้าง";
  return null;
}

/** path ที่ลบหรือเขียนทับได้: อยู่ในโฟลเดอร์งาน ไม่ใช่ตัวโฟลเดอร์ และไม่ใช่ข้อมูลของ git หรือ stili */
function writable(path: string, ctx: GuardContext, cwd: string): boolean {
  if (/^\/dev\/(null|stdout|stderr)$/.test(path) || /^(\/private)?\/tmp\/./.test(path)) return true;
  if (/^~|\$/.test(path)) return false;
  const full = resolve(cwd, path);
  if (!inside(ctx.root, full)) return false;
  const rel = relative(resolve(ctx.root), full);
  return rel !== "" && !/(^|\/)(\.git|\.stili)(\/|$)/.test(rel);
}

/** เนื้อหา heredoc เป็นข้อมูล ยกเว้นเมื่อส่งเข้า shell */
function withoutHeredocs(command: string): string {
  return command.replace(/<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2(?=\n|$)/g,
    (_, quote: string, _tag, rest: string, body: string, at: number) => {
      const line = command.slice(command.lastIndexOf("\n", at) + 1, at) + rest;
      if (/(^|[;&|(]\s*)(sh|bash|zsh)\b/.test(line)) return `${rest}\n${body}`;
      // heredoc แบบไม่ quote ยังรัน $( ) ข้างใน
      return `${rest}\n${quote ? "" : substitutions(body).map((s) => `$(${s})`).join(" ")}`;
    });
}

export function blockedCommand(input: string, ctx: GuardContext, depth = 0): string | null {
  const command = withoutHeredocs(input);
  if (depth > 3) return "คำสั่งซ้อนกันหลายชั้นเกินไป";
  for (const inner of substitutions(command)) {
    const why = blockedCommand(inner, ctx, depth + 1);
    if (why) return why;
  }
  let cwd = ctx.root;
  for (const words of split(command)) {
    // ปลายทางของ redirect
    for (let i = 0; i < words.length; i++)
      if (words[i] === ">" && words[i + 1] && !writable(words[i + 1]!, ctx, cwd)) return `เขียนนอกโฟลเดอร์งาน: ${words[i + 1]}`;

    let args = words.filter((w, i) => w !== ">" && words[i - 1] !== ">");
    // ข้ามตัวแปรและคำสั่งที่ห่อคำสั่งอื่น
    while (args.length && (/^[A-Za-z_]\w*=/.test(args[0]!) || /^(env|command|nohup|time|nice|exec|xargs|timeout|then|do|else|if|while|!|\{)$/.test(args[0]!)
      || (args.length > 1 && /^(-|\d+[smhd]?$)/.test(args[0]!)))) args = args.slice(1);
    const name = args[0]?.split("/").pop();
    const rest = args.slice(1);
    if (!name) continue;

    if (/^(sh|bash|zsh|eval)$/.test(name)) {
      const script = name === "eval" ? rest.join(" ") : rest[rest.findIndex((a) => /^-\w*c$/.test(a)) + 1];
      const why = script ? blockedCommand(script, ctx, depth + 1) : null;
      if (why) return why;
    }
    if (name === "cd") { cwd = resolve(cwd, rest[0] ?? "/"); continue; }
    if (name === "sudo" || name === "doas") return "ใช้สิทธิ์ผู้ดูแลระบบ";
    if (/^(mkfs.*|diskutil|shutdown|reboot|killall|pkill)$/.test(name)) return `คำสั่งระบบ ${name}`;
    if (name === "dd" && rest.some((a) => a.startsWith("of=") && !writable(a.slice(3), ctx, cwd))) return "dd เขียนนอกโฟลเดอร์งาน";
    // Arctri เปิด agent และรวมเข้า main ได้เอง ข้ามการตรวจและ PR ของ stili
    if (name === "arctri" && /^(spawn|merge|discard|send|close)$/.test(rest[0] ?? "")) return `arctri ${rest[0]} ข้ามการตรวจของ stili ระหว่างงานจากบอร์ด`;
    if (name === "git") { const why = git(rest, ctx, cwd); if (why) return why; }
    if (name === "gh") {
      const [a, b] = rest;
      if ((a === "pr" && (b === "merge" || b === "create" || b === "close")) || (a === "repo" && /^(delete|archive|edit)$/.test(b ?? ""))
        || (a === "release" && b === "delete") || (a === "api" && rest.some((x, i) => /^(-X|--method)$/.test(rest[i - 1] ?? "") && x !== "GET")))
        return `gh ${a} ${b ?? ""} เปลี่ยนข้อมูลบน GitHub`;
    }
    const targets = rest.filter((a) => !a.startsWith("-"));
    const outside = (list: string[]) => list.find((a) => !writable(a, ctx, cwd));
    let bad: string | undefined;
    if (/^(rm|rmdir|unlink|shred|truncate|mv)$/.test(name)) bad = outside(targets);
    else if (name === "tee") bad = outside(targets);
    else if (/^(cp|ln|rsync|install)$/.test(name)) bad = outside(targets.slice(-1));
    else if (name === "find" && (has(rest, "-delete") || rest.some((a) => /^(rm|shred|mv)$/.test(a)))) {
      const start = rest.slice(0, rest.findIndex((a) => a.startsWith("-"))).filter((a) => a !== ".");
      bad = outside(start);
    }
    if (bad) return `ลบหรือเขียนนอกโฟลเดอร์งาน: ${bad}`;
  }
  return null;
}

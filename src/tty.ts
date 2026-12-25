// คำสั่งดูและคุมบอร์ดจาก terminal เป็น client ของ server ตัวเดียวกับหน้าเว็บ
import { diskWarning } from "./disk";

type Info = { port: number; token: string };

export const HELP = `  work [option ของ claude]        เปิด claude เป็นคนงานในแท็บนี้
  ls [-w] [-a]                    การ์ดและคำขอที่รอ (-w อัปเดตสด, -a รวมที่ปิดแล้ว)
  add "ชื่อการ์ด" ["รายละเอียด"]      เพิ่มลง Backlog ของโปรเจกต์ในโฟลเดอร์นี้
  start|stop|done <key>           เข้าคิว / หยุด / ปิดการ์ด
  say <key> "ข้อความ"               สั่งต่อ
  asks · yes <n> · no <n> [เหตุผล]   ดูและตอบคำขอสิทธิ์`;

const COMMANDS = ["ls", "start", "stop", "done", "say", "asks", "yes", "no", "add"];
/** `add` ที่ไม่มีชื่อการ์ดอ่านจาก stdin และ `stop` เฉย ๆ คือปิด server เป็นของเดิม */
export const has = (cmd: string | undefined, args: string[]) =>
  COMMANDS.includes(cmd ?? "") && !((cmd === "add" || cmd === "stop") && !args.length);

const STATUS: Record<string, string> = { backlog: "Backlog", queued: "รอคิว", running: "กำลังทำ", escalated: "รอคุณ", stopped: "หยุด", pr: "เปิด PR", done: "รีวิว", closed: "เสร็จ" };
const MARK: Record<string, string> = { todo: "○", doing: "◐", done: "✓", failed: "✗" };

async function call(info: Info, path: string, body?: object): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${info.port}${path}`, {
    method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
  });
  const data = (await res.json()) as any;
  if (!res.ok) throw new Error(data.error ?? `server ตอบ ${res.status}`);
  return data;
}

/** คำขอทั้งหมด พร้อมเลขที่พิมพ์ตอบได้ ซึ่งไม่เปลี่ยนเมื่อมีคำขอใหม่ */
function asks(s: any) {
  const key = (sid: string) => s.tasks.find((t: any) => t.session === sid && t.status === "running")?.key ?? "terminal";
  return [
    ...s.terminals.questions.map((q: any) => ({ n: q.id.slice(1), path: "/api/term/answer", id: q.id, who: key(q.sessionId), tool: q.tool, input: q.input, note: q.note })),
    ...Object.entries(s.running).flatMap(([taskId, r]: [string, any]) => r.questions.map((q: any) => {
      const who = s.tasks.find((t: any) => t.id === taskId)?.key ?? taskId;
      return { n: `${who}.${q.id.split("-").pop()}`, path: "/api/answer", id: q.id, who, tool: q.tool, input: q.input, note: q.note };
    })),
  ];
}

const askLine = (q: any) =>
  `  [${q.n}] ${q.who} ขอใช้ ${q.tool}: ${String(q.input?.command ?? q.input?.file_path ?? q.input?.questions?.[0]?.question ?? JSON.stringify(q.input)).slice(0, 200)}${q.note ? `\n       ${q.note}` : ""}`;

function board(s: any, all: boolean): string {
  const out: string[] = [];
  const workers = s.terminals.sessions.filter((x: any) => x.worker);
  for (const p of s.projects) {
    const list = s.tasks.filter((t: any) => t.projectId === p.id && (all || t.status !== "closed"));
    const mine = workers.filter((w: any) => w.projectId === p.id);
    if (!list.length && !mine.length) continue;
    out.push(`${p.name}  (คนงาน ${mine.length})`);
    if (p.batch) out.push(`  PR รวม: ${p.batch.prUrl ?? `ยังไม่เปิด (${p.batch.branch})`}${p.batch.error ? `  — ${p.batch.error.split("\n")[0]}` : ""}`);
    for (const t of list) {
      const worker = mine.findIndex((w: any) => w.sessionId === t.session);
      const where = t.status === "running" ? (worker >= 0 ? `คนงาน ${worker + 1}` : t.session ? "terminal" : "เบื้องหลัง")
        : t.status === "queued" && s.settings.run === "tabs" && !t.background && mine.length ? "รอคนงานว่าง"
        : t.prUrl ?? t.reason?.split("\n")[0] ?? "";
      const steps = t.status === "running" || t.status === "escalated" ? (t.steps ?? []).map((x: any) => `${x.id} ${MARK[x.status]}`).join(" ") : "";
      const now = t.status === "running" ? s.running[t.id]?.now : undefined;
      out.push(`  ${t.key.padEnd(8)} ${STATUS[t.status].padEnd(8)} ${t.title.split("\n")[0].slice(0, 50)}${where ? `  — ${where}` : ""}${steps ? `  [${steps}]` : ""}`);
      if (now) out.push(`           ⏳ ${now}`);
    }
  }
  const waiting = asks(s);
  if (waiting.length) out.push("", `คำขอที่รอคุณ (ตอบด้วย stili yes <n> หรือ no <n>)`, ...waiting.map(askLine));
  return out.join("\n") || "ยังไม่มีการ์ด";
}

export async function run(cmd: string, args: string[], info: Info | null): Promise<void> {
  if (!info) throw new Error("server ยังไม่เปิด พิมพ์ stili open");
  const state = () => call(info, "/api/state");
  if (cmd === "ls") {
    const all = args.includes("-a");
    const view = async () => [diskWarning(), board(await state(), all)].filter(Boolean).join("\n");
    if (!args.includes("-w")) return console.log(await view());
    for (;;) {
      const text = await view();
      process.stdout.write(`\x1b[2J\x1b[H${text}\n\n(Ctrl+C ออก)\n`);
      await Bun.sleep(2000);
    }
  }
  if (cmd === "add") {
    const t = await call(info, "/api/tasks", { path: process.cwd(), title: args[0], body: args.slice(1).join(" "), backlog: true });
    return console.log(`เพิ่มลง Backlog แล้ว ${t.key}: ${t.title}`);
  }
  const s = await state();
  if (cmd === "asks") return console.log(asks(s).map(askLine).join("\n") || "ไม่มีคำขอที่รอ");
  if (cmd === "yes" || cmd === "no") {
    const q = asks(s).find((x) => x.n.toLowerCase() === args[0]?.toLowerCase());
    if (!q) throw new Error("ไม่พบคำขอเลขนี้ ดูด้วย stili asks");
    if (q.tool === "AskUserQuestion") throw new Error("คำถามแบบตัวเลือก ตอบในแท็บคนงานหรือหน้าเว็บ");
    await call(info, q.path, { id: q.id, allow: cmd === "yes", message: args.slice(1).join(" ") || undefined });
    return console.log(`${cmd === "yes" ? "อนุมัติ" : "ไม่อนุมัติ"}แล้ว`);
  }
  // key ซ้ำข้ามโปรเจกต์ได้ โปรเจกต์ของโฟลเดอร์นี้มาก่อน
  const found = s.tasks.filter((t: any) => t.key.toLowerCase() === args[0]?.toLowerCase());
  const here = s.projects.find((p: any) => process.cwd() === p.path || process.cwd().startsWith(`${p.path}/`));
  const t = found.find((x: any) => x.projectId === here?.id) ?? found[0];
  if (!t) throw new Error(`ไม่พบการ์ด ${args[0] ?? ""} ดูด้วย stili ls -a`);
  if (cmd === "stop") await call(info, "/api/stop", { taskId: t.id });
  if (cmd === "say") await call(info, "/api/say", { taskId: t.id, text: args.slice(1).join(" ") });
  if (cmd === "start" || cmd === "done") {
    const r = await call(info, "/api/tasks/move", { taskId: t.id, to: cmd === "start" ? "queued" : "closed" });
    if (r.needsText) throw new Error(`งานนี้เคยจบรอบแล้ว บอกว่าจะให้ทำอะไรต่อด้วย stili say ${t.key} "..."`);
  }
  console.log({ stop: "หยุดแล้ว", say: "ส่งแล้ว", start: "เข้าคิวแล้ว", done: "ปิดการ์ดแล้ว" }[cmd as "stop"] + ` ${t.key}`);
}

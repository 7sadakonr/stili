// คำสั่งดูและคุมบอร์ดจาก terminal เป็น client ของ server ตัวเดียวกับหน้าเว็บ
type Info = { port: number; token: string };

export const HELP = `  ls [-w] [-a]                    การ์ดและคำขอที่รอ (-w อัปเดตสด, -a รวมที่ปิดแล้ว)
  add "ชื่อการ์ด" ["รายละเอียด"]      เพิ่มลง Backlog ของโปรเจกต์ในโฟลเดอร์นี้
  start|stop|done <key>           เข้าคิว / หยุด / ปิดการ์ด
  say <key> "ข้อความ"               สั่งต่อ`;

const COMMANDS = ["ls", "start", "stop", "done", "say", "add"];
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

function board(s: any, all: boolean): string {
  const out: string[] = [];
  if (s.lowDisk !== undefined) out.push(`พื้นที่เหลือ ${s.lowDisk} GB จึงยังไม่เริ่มการ์ดใหม่`);
  for (const p of s.projects) {
    const list = s.tasks.filter((t: any) => t.projectId === p.id && (all || t.status !== "closed"));
    const mine = s.terminals.sessions.filter((x: any) => x.projectId === p.id);
    if (!list.length) continue;
    out.push(`${p.name}  (claude ${mine.length})`);
    if (p.batch) out.push(`  PR รวม: ${p.batch.prUrl ?? `ยังไม่เปิด (${p.batch.branch})`}${p.batch.error ? `  — ${p.batch.error.split("\n")[0]}` : ""}`);
    for (const t of list) {
      const where = t.status === "running" ? "terminal"
        : t.status === "queued" && !mine.length ? "รอเปิด claude ในโปรเจกต์นี้"
        : t.prUrl ?? t.reason?.split("\n")[0] ?? "";
      const steps = t.status === "running" || t.status === "escalated" ? (t.steps ?? []).map((x: any) => `${x.id} ${MARK[x.status]}`).join(" ") : "";
      out.push(`  ${t.key.padEnd(8)} ${STATUS[t.status].padEnd(8)} ${t.title.split("\n")[0].slice(0, 50)}${where ? `  — ${where}` : ""}${steps ? `  [${steps}]` : ""}`);
      const agents = t.status === "running" ? mine.find((x: any) => x.sessionId === t.session)?.agents ?? [] : [];
      for (const a of agents.filter((x: any) => x.status === "doing"))
        out.push(`             ${a.parent ? "  └ " : ""}◐ ${a.title.slice(0, 40)}${a.activity ? `  ${a.activity}` : ""}`);
    }
  }
  return out.join("\n") || "ยังไม่มีการ์ด";
}

export async function run(cmd: string, args: string[], info: Info | null): Promise<void> {
  if (!info) throw new Error("server ยังไม่เปิด พิมพ์ stili open");
  const state = () => call(info, "/api/state");
  if (cmd === "ls") {
    const all = args.includes("-a");
    if (!args.includes("-w")) return console.log(board(await state(), all));
    for (;;) {
      const text = board(await state(), all);
      process.stdout.write(`\x1b[2J\x1b[H${text}\n\n(Ctrl+C ออก)\n`);
      await Bun.sleep(2000);
    }
  }
  if (cmd === "add") {
    const t = await call(info, "/api/tasks", { path: process.cwd(), title: args[0], body: args.slice(1).join(" "), backlog: true });
    return console.log(`เพิ่มลง Backlog แล้ว ${t.key}: ${t.title}`);
  }
  const s = await state();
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

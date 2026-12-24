// loop จนถึงเป้าหมาย: ผ่านตรวจปกติแล้วให้ผู้ตรวจอิสระเทียบกับข้อความการ์ด ไม่ครบให้วางแผนรอบใหม่
import * as store from "./store";
import type { Project, Task } from "./store";

type Loop = NonNullable<Task["loops"]>[number];
const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

export function looping(t: Task): boolean {
  const { maxLoops, unattended } = store.config();
  return maxLoops > 0 && !!t.auto && !t.adopted && !t.syncing && t.place === "worktree" && (!!t.goal || unattended);
}

/** ครบรอบแล้วยังไม่ถึงเป้า ลองใหม่เองไม่มีประโยชน์ */
export function exhausted(t: Task): boolean {
  const { maxLoops } = store.config();
  return maxLoops > 0 && !!t.loops?.length && !t.loops.at(-1)!.pass && t.loops.length >= maxLoops;
}

export function goalBrief(t: Task, summary: string): string {
  const asked = t.asked?.length ? `\n\n# สั่งเพิ่มภายหลัง (ข้อความหลังชนะข้อความก่อน)\n${t.asked.map((a, i) => `${i + 1}. ${a}`).join("\n")}` : "";
  return `ตรวจว่างานในโฟลเดอร์นี้ถึงเป้าหมายของการ์ดหรือยัง
# เป้าหมาย
${t.title}${t.body ? `\n\n${t.body}` : ""}${asked}

# ที่ทีมรายงาน
${summary}

เทียบกับเป้าหมายข้างบน ไม่ใช่เกณฑ์ของงานย่อย รันและอ่านผลจริง อย่าเชื่อรายงาน ห้ามแก้ไฟล์ และห้ามเรียกร้องสิ่งที่การ์ดไม่ได้ขอ
จบคำตอบด้วยบล็อก \`\`\`json {"pass":true|false,"reason":"สิ่งที่ยังขาด ไม่เกิน 500 ตัวอักษร"}`;
}

const againText = (loops: Loop[]) =>
  `ผู้ตรวจอิสระบอกว่ายังไม่ถึงเป้าหมายของการ์ด (รอบที่ ${loops.length}/${store.config().maxLoops})\nยังขาด: ${loops.at(-1)!.reason}\n\nวิเคราะห์ก่อนว่ารอบที่แล้วพลาดเพราะอะไร แล้วเปลี่ยนวิธี ห้ามทำซ้ำแบบเดิม จากนั้น assign งานใหม่โดยใช้ id ที่ไม่ซ้ำของเดิม`;

/** รอบล่าสุดไม่ผ่านและยังไม่ได้แบ่งงานใหม่ (ถูกพักก่อน Orchestrator ตอบ) คืนข้อความที่ต้องส่งซ้ำ */
export function unplanned(t: Task): string | null {
  const last = t.loops?.at(-1);
  return last && !last.pass && (t.steps?.length ?? 0) <= (last.steps ?? -1) ? againText(t.loops!) : null;
}

/** บันทึกผลรอบนี้แล้วตัดสินว่าส่งมอบ ทำอีกรอบ หรือหยุด */
export function judge(
  project: Project, t: Task, verdict: { pass: boolean; reason: string } | null, tree: string, agent?: string,
  /** tree ที่เก็บไว้ให้รอบหน้าเทียบ */
  keep = tree,
): { loops: Loop[]; next: "ship" | "again" | "stop"; text: string } {
  const past = t.loops ?? [];
  const pass = !!verdict?.pass;
  const reason = verdict ? verdict.reason || "ไม่ได้บอกเหตุผล" : "ผู้ตรวจไม่ได้ให้ผล";
  const loops: Loop[] = [...past, { pass, reason: reason.slice(0, 1500), agent, tree: keep, steps: t.steps?.length ?? 0 }];
  if (pass) return { loops, next: "ship", text: "" };
  const max = store.config().maxLoops;
  store.remember(project, `## ${new Date().toISOString().slice(0, 10)} ${t.title}\nรอบ ${loops.length} ยังไม่ถึงเป้า: ${oneLine(reason, 300)}`);
  const missing = reason.slice(0, 600);
  if (loops.length >= max) return { loops, next: "stop", text: `ทำครบ ${max} รอบแล้วยังไม่ถึงเป้าหมาย ยังขาด: ${missing}` };
  if (past.findLast((l) => !l.pass)?.tree === tree)
    return { loops, next: "stop", text: `ทั้งรอบไม่มีอะไรเปลี่ยน จึงหยุด ยังขาด: ${missing}` };
  return { loops, next: "again", text: againText(loops) };
}

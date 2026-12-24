// การ์ดที่ต้องรอการ์ดอื่น: ตรวจคำขอรอของ agent และเตรียมให้ทำต่อ ใช้ทั้งทีมเบื้องหลังและ claude ใน terminal
import { satisfied } from "./batch";
import * as git from "./git";
import * as store from "./store";
import type { Verdict } from "./verdict";

type Wait = NonNullable<store.Task["wait"]>;
type Patch = Partial<store.Task>;
export type Decision =
  | { kind: "wait"; patch: Patch; wait: Wait }
  | { kind: "go"; patch: Patch; wait: Wait }
  | { kind: "retry"; patch: Patch; text: string }
  | { kind: "escalate"; patch: Patch; reason: string };

/** ตรวจว่างานที่รอมีจริง อยู่โปรเจกต์เดียวกัน และไม่รอกันเป็นวง */
export function blockers(p: store.Project, id: string, input: unknown): string[] {
  const list = store.tasks(p);
  const wanted = [...new Set((Array.isArray(input) ? input : []).map(String))];
  const seen = new Set<string>();
  const reaches = (from: string): boolean => {
    if (from === id) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (list.find((t) => t.id === from)?.blockedBy ?? []).some(reaches);
  };
  for (const b of wanted) {
    if (!list.some((t) => t.id === b)) throw new Error("ไม่พบงานที่ต้องรอ");
    if (reaches(b)) throw new Error("งานรอกันเป็นวง");
  }
  return wanted;
}

const goOn = (wait: Wait) =>
  `ไม่ต้องรอ ${wait.for.join(", ")} แล้ว ตรวจว่าโค้ดที่ต้องใช้อยู่ใน worktree แล้วทำงานต่อ งานที่ทำไว้ก่อนรออยู่ใน worktree นี้ (ดู git log และ git status)`;

/** ตัดสินคำขอรอ ผู้เรียกบันทึก patch เอง t ต้องเป็นค่าล่าสุดจาก store */
export function decide(p: store.Project, t: store.Task, v: Extract<Verdict, { action: "wait" }>): Decision {
  const list = store.tasks(p);
  const key = (x: store.Task) => store.taskKey(p, x);
  const old = t.blockedBy ?? [];
  let asked: store.Task[];
  try {
    asked = v.for.map((k) => {
      const found = list.find((x) => key(x).toLowerCase() === k.toLowerCase());
      if (!found) throw new Error(`ไม่พบการ์ด ${k} ในโปรเจกต์นี้`);
      if (found.id === t.id) throw new Error(`${key(found)} คือการ์ดนี้เอง รอตัวเองไม่ได้`);
      return found;
    });
    asked = [...new Set(asked)];
    // ใบที่ปิดแล้วไม่ทำให้ค้างกัน
    const open = asked.filter((x) => !satisfied(p, x)).map((x) => x.id);
    if (open.length) blockers(p, t.id, [...old, ...open]);
  } catch (e) {
    const why = `ขอรอ ${v.for.join(", ")} ไม่ได้: ${(e as Error).message}`;
    if (t.waitErrors) return { kind: "escalate", patch: { waitErrors: undefined }, reason: `${why}\nเหตุผลที่ขอรอ: ${v.reason}` };
    return { kind: "retry", patch: { waitErrors: 1 }, text: `${why}\nดูรหัสจากหัวข้อ "การ์ดอื่นที่ยังไม่ merge" แล้วตอบใหม่ด้วยบล็อก \`\`\`json ตามรูปแบบที่กำหนด ถ้าไม่ต้องรอแล้วให้ทำงานต่อ` };
  }
  const waited = t.waited ?? [];
  const fresh = asked.filter((x) => !waited.includes(x.id));
  if (!fresh.length)
    return { kind: "escalate", patch: { waitErrors: undefined }, reason: `เคยรอ ${asked.map(key).join(", ")} แล้ว แต่ยังขอรออีก: ${v.reason}` };
  const patch: Patch = { waited: [...waited, ...fresh.map((x) => x.id)], waitErrors: undefined };
  const open = fresh.filter((x) => !satisfied(p, x));
  if (!open.length) return { kind: "go", patch, wait: { for: fresh.map(key), reason: v.reason } };
  const wait = { for: open.map(key), reason: v.reason };
  return {
    kind: "wait", wait,
    patch: {
      ...patch, status: "queued", blockedBy: [...new Set([...old, ...open.map((x) => x.id)])], wait,
      reason: undefined, awaiting: undefined, waitUntil: undefined, startNow: false,
      followup: { member: t.session ? "cli" : t.team.members.find((m) => m.lead)?.id ?? "cli", text: goOn(wait) },
    },
  };
}

type Held = { wait: Wait; waited?: string[]; followup?: store.Task["followup"] };

/** ข้อความที่ผู้ใช้ส่งไว้ระหว่างรอ ไม่นับข้อความที่ระบบตั้งเอง */
export const ownText = ({ wait, followup }: Held) =>
  (followup && !followup.resume && followup.text !== goOn(wait) ? followup.text : undefined);

/** การ์ดกลับมาทำต่อ: รวม branch หลักเข้า worktree เดิม แล้วคืนข้อความที่ส่งให้ agent */
export async function rejoin(p: store.Project, held: Held, ws: store.Workspace): Promise<{ ws: store.Workspace; text: string }> {
  const branches = store.tasks(p).filter((t) => held.waited?.includes(t.id)).flatMap((t) => t.ws?.branch ?? []);
  const r = await git.catchUp(ws, branches);
  return { ws: r.ws, text: [ownText(held), `${goOn(held.wait)}\n${r.text}`].filter(Boolean).join("\n\n") };
}

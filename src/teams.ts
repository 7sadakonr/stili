import { join } from "node:path";
import { config, home, newId, readJson, writeJson } from "./store";

export interface Member { id: string; name: string; prompt: string; model: string; canEdit: boolean; lead: boolean; reviewer?: boolean }
export interface Team {
  id: string; name: string; members: Member[];
  /** เมื่อจบ: เก็บ commit ไว้ใน branch หรือเปิด PR */
  finish: "branch" | "pr";
  maxRounds: number; maxMinutes: number;
  /** ไม่ถามสิทธิ์ ปฏิเสธเองเฉพาะสิ่งที่กู้ไม่ได้ (ไม่ระบุ = เปิด) */
  allowAll?: boolean;
  /** รันคำสั่งตรวจและให้ผู้ตรวจยืนยันก่อนจบ */
  verify?: boolean;
}

const m = (id: string, name: string, model: string, canEdit: boolean, prompt: string, lead = false): Member =>
  ({ id, name, model, canEdit, prompt, lead });

/** บทบาทสำเร็จรูปให้เลือกใส่ทีม */
export const ROLES: Omit<Member, "id" | "lead">[] = [
  { name: "planner", model: "opus", canEdit: false, prompt: "คุณวางแผน: อ่านโค้ดแล้วแตกงานเป็นขั้นที่ตรวจได้ บอกไฟล์ที่ต้องแตะ ความเสี่ยง และวิธีตรวจแต่ละขั้น" },
  { name: "critic", model: "opus", canEdit: false, prompt: "คุณจับผิดแผนและงาน: หาช่องโหว่ กรณีที่ตกหล่น และทางที่ง่ายกว่า บอกเฉพาะเรื่องที่มีหลักฐานจากโค้ด" },
  { name: "verifier", model: "sonnet", canEdit: false, reviewer: true, prompt: "คุณตรวจรับงาน: รันและอ่านผลจริงก่อนตัดสิน เกณฑ์ข้อไหนไม่มีหลักฐานถือว่าไม่ผ่าน" },
  { name: "debugger", model: "sonnet", canEdit: true, prompt: "คุณหาต้นตอบั๊ก: ทำซ้ำก่อน ตั้งสมมติฐานแล้วพิสูจน์ทีละข้อ แก้ที่ต้นตอและรันเทสต์" },
  { name: "designer", model: "sonnet", canEdit: true, prompt: "คุณทำหน้าจอ: ใช้แบบและตัวแปรสีเดิมของโปรเจกต์ ตรวจทั้ง light, dark และจอแคบ" },
  { name: "explorer", model: "haiku", canEdit: false, prompt: "คุณสำรวจโค้ด: หาไฟล์และจุดที่เกี่ยวข้อง ตอบสั้นพร้อม path และบรรทัด" },
];

/** บทบาทของ worker ที่ Advisor เลือกได้ */
export function worker(id: string, name: string, role: string, model: string): Member {
  const prompt = ROLES.find((r) => r.name === role)?.prompt
    ?? (role === "tester" ? "คุณเขียนและรันเทสต์ให้ครอบคลุมเกณฑ์ แล้วรายงานผลตามจริง" : "คุณเขียนโค้ดตามงานที่ได้รับ ตามแบบของโค้ดเดิม แล้วตรวจก่อนรายงาน");
  return { id, name, model, prompt, canEdit: true, lead: false };
}

/** งานที่ส่งให้ claude ใน terminal ไม่มีทีมของ stili */
export const cliTeam = (): Team => ({ id: "cli", name: "claude ใน terminal", members: [], finish: "branch", maxRounds: 1, maxMinutes: 1 });

/** ทีมตั้งต้นของงานที่ AI จัดเอง worker ถูกเพิ่มเมื่อ Advisor แบ่งงาน */
export function autoTeam(model?: string): Team {
  const c = config();
  return {
    id: "auto", name: "AI จัดทีม", finish: "pr", maxRounds: 3, maxMinutes: 180, allowAll: true, verify: true,
    members: [
      // id ยังเป็น advisor เพื่อให้งานจากรุ่นก่อนคุยต่อได้
      { id: "advisor", name: "Orchestrator", model: model || c.advisorModel, canEdit: false, lead: true,
        prompt: "คุณคือ Orchestrator หัวหน้าทีม: อ่านโค้ด แบ่งงาน เลือกคนทำ ให้คำแนะนำเมื่อลูกทีมติด และสรุปผล ห้ามแก้ไฟล์เอง" },
      { id: "reviewer", name: "Reviewer", model: c.reviewerModel, canEdit: false, lead: false, reviewer: true,
        prompt: "คุณตรวจรับงาน: รันและอ่านผลจริงก่อนตัดสิน เกณฑ์ข้อไหนไม่มีหลักฐานถือว่าไม่ผ่าน ห้ามแก้ไฟล์" },
    ],
  };
}

export const PRESETS: Team[] = [
  {
    id: "solo", name: "agent เดี่ยว", finish: "branch", maxRounds: 3, maxMinutes: 60, allowAll: true, verify: false,
    members: [m("agent", "Agent", "sonnet", true, "คุณคือผู้ช่วยเขียนโค้ดที่ทำงานตามคำสั่งของผู้ใช้ เสร็จแล้วรายงานสั้น ๆ ว่าทำอะไรไป", true)],
  },
  {
    id: "dev", name: "ทีมพัฒนา", finish: "branch", maxRounds: 6, maxMinutes: 90, allowAll: true, verify: true,
    members: [
      m("lead", "หัวหน้า", "opus", false, "คุณคือหัวหน้าทีมพัฒนา อ่านโค้ด แตกงานเป็นชิ้นที่ทำพร้อมกันได้ แล้วตรวจผลด้วยตัวเองก่อนปิดงาน", true),
      m("writer", "คนเขียน", "sonnet", true, "คุณเขียนโค้ดตามที่หัวหน้าสั่ง ตามแบบของโค้ดเดิม แล้วรายงานว่าแก้ไฟล์ไหนอย่างไร"),
      m("tester", "คนเทสต์", "sonnet", true, "คุณเขียนและรันเทสต์ของงานนี้ แก้เฉพาะไฟล์เทสต์ แล้วรายงานผลเทสต์ตามจริง"),
      { ...ROLES.find((r) => r.name === "verifier")!, id: "verifier", name: "ผู้ตรวจ", lead: false },
    ],
  },
  {
    id: "bugfix", name: "ทีมแก้บั๊ก", finish: "pr", maxRounds: 3, maxMinutes: 30, allowAll: true, verify: true,
    members: [
      m("orchestrator", "Orchestrator", "opus", false,
        "คุณคือ Orchestrator: อ่าน bug report ทำซ้ำปัญหา หา root cause จ่ายงานให้ Worker พร้อมวิธีตรวจ แล้วตรวจผลเอง ปิดงานได้ต่อเมื่อคุณตรวจเองแล้วว่าปัญหาหายจริง ถ้าทำซ้ำไม่ได้ให้ escalate พร้อมบอกว่าลองอะไรไปแล้ว", true),
      m("worker", "Worker", "sonnet", true, "คุณคือ Worker: แก้โค้ดตามที่ Orchestrator สั่ง รันเทสต์ แล้วรายงานว่าแก้อะไร ผลเป็นอย่างไร และอะไรที่ลองแล้วไม่เวิร์ค"),
      m("advisor", "Advisor", "opus", false, "คุณคือ Advisor ที่รู้ codebase นี้ ตอบว่าแนวทางที่ถามเวิร์คหรือไม่เวิร์คเพราะอะไร อ่านโค้ดได้แต่ไม่แก้"),
    ],
  },
];

const file = () => join(home(), "teams.json");
export const teams = () => readJson<Team[]>(file(), PRESETS);
export const team = (idOrName: string) => teams().find((t) => t.id === idOrName || t.name === idOrName);

/** รับข้อมูลจากหน้าเว็บ ตรวจแล้วคืนทีมที่สะอาด */
export function clean(input: any): Team {
  const text = (v: unknown, what: string, max: number) => {
    const s = String(v ?? "").trim();
    if (!s) throw new Error(`ต้องมี${what}`);
    if (s.length > max) throw new Error(`${what}ยาวเกิน ${max} ตัวอักษร`);
    return s;
  };
  const count = (v: unknown, fallback: number, max: number) => Math.min(max, Math.max(1, Math.floor(Number(v) || fallback)));
  const raw: any[] = Array.isArray(input?.members) ? input.members : [];
  if (!raw.length || raw.length > 8) throw new Error("ทีมต้องมีสมาชิก 1–8 คน");
  const members = raw.map((x) => {
    const model = text(x.model, "model", 60);
    if (!/^[A-Za-z0-9][\w.\[\]-]*$/.test(model)) throw new Error(`ชื่อ model ไม่ถูกต้อง: ${model}`);
    const id = /^[a-z0-9-]{1,30}$/.test(x.id ?? "") ? x.id : newId();
    return { ...m(id, text(x.name, "ชื่อสมาชิก", 40), model, !!x.canEdit, String(x.prompt ?? "").slice(0, 4000), !!x.lead), reviewer: !x.lead && !!x.reviewer };
  });
  if (members.filter((x) => x.lead).length !== 1) throw new Error("ต้องมีหัวหน้าหนึ่งคน");
  if (new Set(members.map((x) => x.name)).size !== members.length || new Set(members.map((x) => x.id)).size !== members.length)
    throw new Error("ชื่อสมาชิกซ้ำกัน");
  return {
    id: /^[a-z0-9-]{1,30}$/.test(input.id ?? "") ? input.id : newId(),
    name: text(input.name, "ชื่อทีม", 40),
    members,
    finish: input.finish === "pr" ? "pr" : "branch",
    maxRounds: count(input.maxRounds, 3, 10),
    maxMinutes: count(input.maxMinutes, 30, 240),
    allowAll: input.allowAll !== false,
    verify: !!input.verify,
  };
}

export function saveTeam(input: unknown): Team {
  const next = clean(input);
  const all = teams();
  if (all.some((t) => t.name === next.name && t.id !== next.id)) throw new Error("มีทีมชื่อนี้แล้ว");
  const i = all.findIndex((t) => t.id === next.id);
  writeJson(file(), i < 0 ? [...all, next] : all.with(i, next));
  return next;
}
export function deleteTeam(id: string) {
  const rest = teams().filter((t) => t.id !== id);
  if (!rest.length) throw new Error("ต้องเหลืออย่างน้อยหนึ่งทีม");
  writeJson(file(), rest);
}

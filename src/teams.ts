// รูปแบบทีมที่เก็บบนการ์ด Orchestrator คือแชตที่ถือการ์ด worker ถูกเพิ่มจากแผน
import { config } from "./store";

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

const PROMPTS: Record<string, string> = {
  debugger: "คุณหาต้นตอบั๊ก: ทำซ้ำก่อน ตั้งสมมติฐานแล้วพิสูจน์ทีละข้อ แก้ที่ต้นตอและรันเทสต์",
  designer: "คุณทำหน้าจอ: ใช้แบบและตัวแปรสีเดิมของโปรเจกต์ ตรวจทั้ง light, dark และจอแคบ",
  tester: "คุณเขียนและรันเทสต์ให้ครอบคลุมเกณฑ์ แล้วรายงานผลตามจริง",
};

/** บทบาทของ worker ที่ Orchestrator เลือกได้ */
export function worker(id: string, name: string, role: string, model: string): Member {
  const prompt = PROMPTS[role] ?? "คุณเขียนโค้ดตามงานที่ได้รับ ตามแบบของโค้ดเดิม แล้วตรวจก่อนรายงาน";
  return { id, name, model, prompt, canEdit: true, lead: false };
}

/** งานที่ส่งให้ claude ใน terminal ไม่มีทีมของ stili */
export const cliTeam = (): Team => ({ id: "cli", name: "claude ใน terminal", members: [], finish: "branch", maxRounds: 1, maxMinutes: 1 });

/** ทีมตั้งต้นของงานที่ AI จัดเอง worker ถูกเพิ่มเมื่อ Orchestrator แบ่งงาน */
export function autoTeam(): Team {
  const c = config();
  return {
    id: "auto", name: "AI จัดทีม", finish: "pr", maxRounds: 3, maxMinutes: 180, allowAll: true, verify: true,
    members: [
      // id ยังเป็น advisor เพื่อให้งานจากรุ่นก่อนคุยต่อได้
      { id: "advisor", name: "Orchestrator", model: c.advisorModel, canEdit: false, lead: true,
        prompt: "คุณคือ Orchestrator หัวหน้าทีม: อ่านโค้ด แบ่งงาน เลือกคนทำ ให้คำแนะนำเมื่อลูกทีมติด และสรุปผล ห้ามแก้ไฟล์เอง" },
      { id: "reviewer", name: "Reviewer", model: c.reviewerModel, canEdit: false, lead: false, reviewer: true,
        prompt: "คุณตรวจรับงาน: รันและอ่านผลจริงก่อนตัดสิน เกณฑ์ข้อไหนไม่มีหลักฐานถือว่าไม่ผ่าน ห้ามแก้ไฟล์" },
    ],
  };
}

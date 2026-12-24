// กฎของงานจากบอร์ดที่ claude ใน terminal ทำ ตรวจก่อนใช้เครื่องมือ (PreToolUse)
// Orchestrator เขียนแผนและสร้าง worker, worker แตกทีมย่อยได้หนึ่งชั้น, reviewer ตรวจ
import { join, resolve } from "node:path";
import { blockedCommand } from "./guard";
import { looping } from "./loop";
import { refusal } from "./policy";
import type { HookInput, Spawn, Sub } from "./sessions";
import type * as store from "./store";
import { parseVerdict, type Verdict } from "./verdict";

export const WORKER = "stili:worker", REVIEWER = "stili:reviewer";
const LEAVES = ["stili:coder", "stili:tester", "stili:debugger", "stili:designer"];

export interface Job { task: store.Task; root: string; orchestrate: boolean }
export type Gate = { deny: string } | { plan: Extract<Verdict, { action: "assign" }> } | null;

export const planPath = (root: string) => join(root, ".stili", "plan.json");

export const PLAN_FORMAT = `{"action":"assign","checks":["bun test"],"tasks":[{"id":"w1","title":"ชื่องาน","instructions":"ต้องทำอะไร ไฟล์ไหน","accept":"เกณฑ์ผ่านที่ตรวจได้","role":"coder","model":"sonnet","after":[]}]}`;

/** id งานย่อยจาก description เช่น "w1 API ตะกร้า" หรือ "ตรวจ w1" */
export const stepOf = (description: string) => description.trim().replace(/^ตรวจ\s*/, "").split(/[\s:]+/)[0] ?? "";

export function gate(job: Job, input: HookInput, agents: Sub[], pending: Spawn[], teamSize: number): Gate {
  const tool = input.tool_name ?? "";
  const given = input.tool_input ?? {};
  const main = !input.agent_id;
  const place = job.task.place;

  // MCP ของ Arctri ห้ามเฉพาะตัวที่เปิด รวม ลบ หรือสั่ง agent ตัวที่อ่านหรือรายงานใช้ได้
  if (tool.startsWith("mcp__")) {
    const at = tool.lastIndexOf("__");
    const name = tool.slice(at + 2);
    return tool.slice(5, at).includes("arctri") && /^(space_(create|send|merge|delete)|agent_(spawn|send|close))$/.test(name)
      ? { deny: `arctri ${name} ข้ามการตรวจของ stili ระหว่างงานจากบอร์ด ใช้ ${WORKER} แทน` } : null;
  }

  if (tool === "Bash") {
    const why = blockedCommand(String(given.command ?? ""), { root: job.root, place });
    return why ? { deny: why } : null;
  }

  if (tool === "Edit" || tool === "Write" || tool === "NotebookEdit") {
    const path = String(given.file_path ?? given.notebook_path ?? "");
    if (job.orchestrate && resolve(job.root, path) === planPath(job.root)) {
      if (!main) return { deny: "แผนเป็นของ Orchestrator" };
      if (tool !== "Write") return { deny: "เขียนแผนใหม่ทั้งไฟล์ด้วย Write" };
      const v = parseVerdict(String(given.content ?? ""));
      return v?.action === "assign" ? { plan: v }
        : { deny: `แผนไม่ตรงรูปแบบ ต้องเป็น JSON ล้วนแบบนี้ (id ไม่ซ้ำ, after อ้าง id ที่มี):\n${PLAN_FORMAT}` };
    }
    if (/^(\/private)?\/tmp\//.test(path)) return null;
    const why = refusal(tool, given, { root: job.root, place, canEdit: true });
    if (why) return { deny: why };
    return job.orchestrate && main ? { deny: "Orchestrator ไม่แก้ไฟล์เอง สร้าง stili:worker ให้ทำ" } : null;
  }

  if (tool !== "Agent" || !job.orchestrate) return null;
  const type = String(given.subagent_type ?? "");
  if (given.name) return { deny: "ห้ามสร้าง teammate อย่าใส่ name ใช้ subagent เท่านั้น" };
  const busy = (list: (Sub | Spawn)[]) => list.filter((a) => !("status" in a) || a.status === "doing");
  const running = busy([...agents, ...pending]);

  if (!main) {
    const caller = agents.find((a) => a.id === input.agent_id);
    if (caller?.type !== WORKER) return { deny: "เฉพาะ worker แตกทีมย่อยได้" };
    if (!LEAVES.includes(type)) return { deny: `ทีมย่อยใช้ได้เฉพาะ ${LEAVES.join(", ")}` };
    if (running.filter((a) => a.parent === caller.id).length >= teamSize) return { deny: `ทีมย่อยทำพร้อมกันได้ ${teamSize} คน รอคนก่อนเสร็จ` };
    return null;
  }

  if (type !== WORKER && type !== REVIEWER) return { deny: `Orchestrator สร้างได้เฉพาะ ${WORKER} และ ${REVIEWER}` };
  const steps = job.task.steps ?? [];
  if (!steps.length) return { deny: `เขียนแผนลง ${planPath(job.root)} ก่อน` };
  // ผู้ตรวจเป้าหมายตรวจทั้งการ์ด ไม่ผูกกับงานย่อย
  if (type === REVIEWER && stepOf(String(given.description ?? "")) === "goal" && looping(job.task)) {
    // ผล pass จากงานครึ่งเดียวจะเปิด PR ได้ จึงต้องรอครบทุกชิ้น
    const left = steps.filter((s) => s.status !== "done").map((s) => s.id);
    return left.length ? { deny: `ตรวจ goal ต้องรอ ${left.join(", ")} ผ่านการตรวจก่อน` } : null;
  }
  const step = steps.find((s) => s.id === stepOf(String(given.description ?? "")));
  if (!step) return { deny: `description ต้องขึ้นต้นด้วย id งานในแผน: ${steps.map((s) => s.id).join(", ")}` };
  if (type === REVIEWER) return null;
  const waiting = step.after.filter((id) => steps.find((s) => s.id === id)?.status !== "done");
  if (waiting.length) return { deny: `${step.id} ต้องรอ ${waiting.join(", ")} ผ่านการตรวจก่อน` };
  const workers = running.filter((a) => a.type === WORKER);
  if (workers.some((a) => stepOf(a.title) === step.id)) return { deny: `${step.id} มี worker ทำอยู่แล้ว` };
  if (workers.length >= teamSize) return { deny: `worker ทำพร้อมกันได้ ${teamSize} คน รอคนก่อนเสร็จ` };
  return null;
}

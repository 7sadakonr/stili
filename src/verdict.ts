export interface Plan { stories: { title: string; accept: string }[]; checks: string[] }
export const WORKER_ROLES = ["coder", "tester", "debugger", "designer"] as const;
export const MODELS = ["haiku", "sonnet", "opus"] as const;
export const MAX_STEPS_PER_ASSIGN = 8;
export const MAX_CARDS = 12;
export const MAX_FOUND = 3;
export interface Assigned { id: string; title: string; accept: string; instructions: string; role: string; model: string; after: string[] }
export interface Card { id: string; title: string; body: string; priority: number; after: string[] }
export interface Found { title: string; body: string; priority: number }
export type Verdict =
  | { action: "assign"; setup: string; checks: string[]; tasks: Assigned[] }
  | { action: "needs_info"; questions: string[] }
  | { action: "wait"; for: string[]; reason: string }
  | ({ action: "plan" } & Plan)
  | { action: "dispatch"; tasks: { to: string; instructions: string }[] }
  | { action: "done"; title: string; summary: string; risk?: string; found?: Found[] }
  | { action: "cards"; cards: Card[] }
  | { action: "escalate"; reason: string };

const filled = (v: unknown) => typeof v === "string" && !!v.trim();
const commands = (v: unknown): string[] => (Array.isArray(v) ? v : []).filter(filled).slice(0, 5);

function assigned(list: any): Assigned[] | null {
  if (!Array.isArray(list) || !list.length || list.length > MAX_STEPS_PER_ASSIGN) return null;
  if (!list.every((t) => filled(t?.title) && filled(t?.accept) && filled(t?.instructions))) return null;
  const out: Assigned[] = list.map((t, i) => ({
    id: String(t.id ?? i + 1), title: t.title.trim().slice(0, 120), accept: t.accept, instructions: t.instructions,
    role: WORKER_ROLES.includes(t.role) ? t.role : "coder", model: MODELS.includes(t.model) ? t.model : "sonnet",
    after: (Array.isArray(t.after) ? t.after : []).map(String),
  }));
  return ordered(out) ? out : null;
}

/** เรียงตามลำดับก่อนหลัง คืน null ถ้า id ซ้ำ อ้างตัวที่ไม่มี หรือรอกันเป็นวง */
export function ordered<T extends { id: string; after: string[] }>(list: T[]): T[] | null {
  const ids = new Set(list.map((t) => t.id));
  if (ids.size !== list.length || list.some((t) => t.after.some((a) => !ids.has(a)))) return null;
  const done = new Set<string>();
  const out: T[] = [];
  while (out.length < list.length) {
    const ready = list.filter((t) => !done.has(t.id) && t.after.every((a) => done.has(a)));
    if (!ready.length) return null;
    ready.forEach((t) => { done.add(t.id); out.push(t); });
  }
  return out;
}

const card = (t: any): Found => ({ title: t.title.trim().slice(0, 120), body: String(t.body ?? "").slice(0, 4000), priority: [1, 2, 3, 4].includes(t.priority) ? t.priority : 3 });
function cards(list: any): Card[] | null {
  if (!Array.isArray(list) || !list.length || list.length > MAX_CARDS || !list.every((t) => filled(t?.title))) return null;
  const out = list.map((t, i) => ({ id: String(t.id ?? i + 1), ...card(t), after: (Array.isArray(t.after) ? t.after : []).map(String) }));
  return ordered(out) ? out : null;
}

function lastJson(text: string): any {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)\n\s*```/g)].map((m) => m[1]!);
  return JSON.parse(blocks.at(-1) ?? text.trim());
}

export function parseReview(text: string): { pass: boolean; reason: string } | null {
  try {
    const v = lastJson(text);
    return typeof v.pass === "boolean" ? { pass: v.pass, reason: String(v.reason ?? "") } : null;
  } catch {
    return null;
  }
}

/** อ่านคำสั่งจากบล็อก ```json สุดท้ายของหัวหน้าทีม */
export function parseVerdict(text: string): Verdict | null {
  try {
    const v = lastJson(text);
    if (v.action === "plan") {
      if (!Array.isArray(v.stories) || !v.stories.length || !v.stories.every((s: any) => filled(s?.title) && filled(s?.accept))) return null;
      return { action: "plan", stories: v.stories.slice(0, 20), checks: commands(v.checks) };
    }
    if (v.action === "assign") {
      const tasks = assigned(v.tasks);
      return tasks ? { action: "assign", setup: filled(v.setup) ? v.setup.trim() : "", checks: commands(v.checks), tasks } : null;
    }
    if (v.action === "needs_info") {
      const questions = commands(v.questions);
      return questions.length ? { action: "needs_info", questions } : null;
    }
    if (v.action === "wait") {
      if (!Array.isArray(v.for) || !v.for.length || !v.for.every(filled) || !filled(v.reason)) return null;
      return { action: "wait", for: [...new Set<string>(v.for.map((k: string) => k.trim()))], reason: v.reason.trim() };
    }
    if (v.action === "dispatch")
      return Array.isArray(v.tasks) && v.tasks.length && v.tasks.every((t: any) => filled(t?.to) && filled(t?.instructions)) ? v : null;
    if (v.action === "done") {
      if (!filled(v.title) || !filled(v.summary)) return null;
      return { ...v, found: (Array.isArray(v.found) ? v.found : []).filter((t: any) => filled(t?.title)).slice(0, MAX_FOUND).map(card) };
    }
    if (v.action === "cards") {
      const list = cards(v.cards);
      return list ? { action: "cards", cards: list } : null;
    }
    if (v.action === "escalate") return filled(v.reason) ? v : null;
    return null;
  } catch {
    return null;
  }
}

export interface Plan { stories: { title: string; accept: string }[]; checks: string[] }
export type Verdict =
  | ({ action: "plan" } & Plan)
  | { action: "dispatch"; tasks: { to: string; instructions: string }[] }
  | { action: "done"; title: string; summary: string }
  | { action: "escalate"; reason: string };

const filled = (v: unknown) => typeof v === "string" && !!v.trim();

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
      return { action: "plan", stories: v.stories.slice(0, 20), checks: (Array.isArray(v.checks) ? v.checks : []).filter(filled).slice(0, 5) };
    }
    if (v.action === "dispatch")
      return Array.isArray(v.tasks) && v.tasks.length && v.tasks.every((t: any) => filled(t?.to) && filled(t?.instructions)) ? v : null;
    if (v.action === "done") return filled(v.title) && filled(v.summary) ? v : null;
    if (v.action === "escalate") return filled(v.reason) ? v : null;
    return null;
  } catch {
    return null;
  }
}

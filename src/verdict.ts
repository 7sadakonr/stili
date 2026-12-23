export type Verdict =
  | { action: "dispatch"; tasks: { to: string; instructions: string }[] }
  | { action: "done"; title: string; summary: string }
  | { action: "escalate"; reason: string };

const filled = (v: unknown) => typeof v === "string" && !!v.trim();

/** อ่านคำสั่งจากบล็อก ```json สุดท้ายของหัวหน้าทีม */
export function parseVerdict(text: string): Verdict | null {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)\n\s*```/g)].map((m) => m[1]!);
  const raw = blocks.at(-1) ?? text.trim();
  try {
    const v = JSON.parse(raw);
    if (v.action === "dispatch")
      return Array.isArray(v.tasks) && v.tasks.length && v.tasks.every((t: any) => filled(t?.to) && filled(t?.instructions)) ? v : null;
    if (v.action === "done") return filled(v.title) && filled(v.summary) ? v : null;
    if (v.action === "escalate") return filled(v.reason) ? v : null;
    return null;
  } catch {
    return null;
  }
}

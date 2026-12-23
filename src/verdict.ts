export type Verdict =
  | { action: "dispatch"; instructions: string }
  | { action: "advise"; question: string }
  | { action: "done"; title: string; summary: string }
  | { action: "escalate"; reason: string };

const REQUIRED = { dispatch: ["instructions"], advise: ["question"], done: ["title", "summary"], escalate: ["reason"] } as const;

/** อ่านคำสั่งจากบล็อก ```json สุดท้ายของ Orchestrator */
export function parseVerdict(text: string): Verdict | null {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)\n\s*```/g)].map((m) => m[1]!);
  const raw = blocks.at(-1) ?? text.trim();
  try {
    const v = JSON.parse(raw);
    const need = REQUIRED[v.action as keyof typeof REQUIRED];
    return need && need.every((k) => typeof v[k] === "string" && v[k].trim()) ? v : null;
  } catch {
    return null;
  }
}

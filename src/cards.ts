// การ์ดที่ AI เปิดเอง ใช้ทั้งทีมเบื้องหลังและงานที่ claude ใน terminal ทำ
import * as store from "./store";
import { autoTeam } from "./teams";
import type { Found } from "./verdict";

export function openCard(p: store.Project, from: store.Task, c: Found, kind: "goal" | "found", blockedBy: string[] = []) {
  const origin = kind === "goal" ? `จากเป้าหมาย: ${from.title}` : `เจอระหว่างทำ: ${from.title}`;
  return store.addTask(p, {
    title: c.title, body: `${c.body}\n\n(${origin})`, priority: c.priority, blockedBy, source: "web",
    team: autoTeam(), auto: true, openedBy: { kind, task: from.id },
    attachments: kind === "goal" ? from.attachments : undefined, skills: kind === "goal" ? from.skills : undefined,
  });
}

/** งานที่เปิดจากการเจอระหว่างทำเปิดต่อไม่ได้อีก ไม่ให้งอกไม่จบ คืนชื่อการ์ดที่เปิด */
export function openFound(p: store.Project, from: store.Task, found: Found[] = []): string[] {
  if (from.openedBy?.kind === "found") return [];
  const known = new Set(store.tasks(p).filter((t) => t.status !== "closed").map((t) => t.title));
  const fresh = found.filter((c) => !known.has(c.title) && !!known.add(c.title));
  // โค้ดของต้นทางอาจยังรอเข้า branch รวม งานต่อต้องรอให้เข้าก่อน
  for (const c of fresh) openCard(p, from, c, "found", store.batching(p) ? [from.id] : undefined);
  return fresh.map((c) => c.title);
}

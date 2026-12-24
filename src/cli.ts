// งานที่ claude ใน terminal ทำ: มันเป็น Orchestrator และแตก subagent ให้คุณดู ส่วน stili ตรวจ commit และเปิด PR
import { join } from "node:path";
import { openFound } from "./cards";
import { PLAN_FORMAT, planPath, REVIEWER, WORKER } from "./gate";
import { decisions, settleCard } from "./batch";
import * as git from "./git";
import { blockedCommand } from "./guard";
import { goalBrief, judge, looping, unplanned } from "./loop";
import { extras, INTERVIEW, WAIT, WAIT_RULE } from "./prompts";
import { runShell, type Deps } from "./shell";
import * as store from "./store";
import { parseReview, parseVerdict, WORKER_ROLES } from "./verdict";
import { decide, rejoin } from "./waiting";

const MAX_CHECKS = 3;

const ending = `เมื่อจบ ตอบโดยมีบล็อก \`\`\`json หนึ่งบล็อกท้ายคำตอบเสมอ เลือกหนึ่งอย่าง:
{"action":"done","title":"หัวข้อ commit/PR","summary":"ทำอะไรไป และตรวจอย่างไรได้ผลอย่างไร","risk":"สิ่งที่อาจพังและวิธีย้อน","checks":["bun test"],"found":[{"title":"บั๊กหรืองานนอกขอบเขตที่เจอ","body":"รายละเอียด","priority":3}]}
{"action":"needs_info","questions":["คำถาม"]}
${WAIT}
{"action":"escalate","reason":"ทำไม่ได้เพราะอะไร"}
${WAIT_RULE}
checks คือคำสั่ง shell จริงที่ stili จะรันซ้ำเอง (เทสต์หรือ build ของโปรเจกต์ที่จบเอง) ห้ามใส่คำอธิบาย ไม่มีให้ใส่ []`;

const where = (ws: store.Workspace | undefined) => (ws?.branch
  ? `ทำงานทั้งหมดในโฟลเดอร์ ${ws.dir} เท่านั้น (git worktree ของงานนี้ branch ${ws.branch}) ใช้ path เต็ม และ cd เข้าโฟลเดอร์นี้ก่อนรันคำสั่ง ห้ามแก้ไฟล์ในโฟลเดอร์อื่น ห้าม push หรือเปิด PR เอง stili ทำให้`
  : "ทำในโฟลเดอร์จริงของผู้ใช้ ห้าม commit, push หรือเปิด PR");

/** วิธีทำแบบ Orchestrator กฎเหล่านี้ hook บังคับจริง (ดู gate.ts) */
const orchestrate = (root: string) => `- คุณคือ Orchestrator: อ่านโค้ด แบ่งงาน คุมงาน และสรุป ห้ามแก้ไฟล์เอง
- ก่อนอื่นเขียนแผนด้วย Write ลง ${planPath(root)} เป็น JSON ล้วน:
${PLAN_FORMAT}
  checks คือคำสั่งตรวจที่ stili จะรันซ้ำตอนปิดงาน ใส่เฉพาะที่โปรเจกต์นี้มีจริงหรืองานนี้จะสร้างให้มี ไม่มีใส่ [] เปลี่ยนใจให้เขียนแผนใหม่
  คุณคิดและวางแผน worker ลงมือตามแผน: อ่านโค้ดจริงและตัดสินใจเรื่องการออกแบบให้จบก่อน instructions ต้องบอกไฟล์ พฤติกรรมที่ต้องการ กรณีขอบ สิ่งที่ห้ามแตะ และวิธีตรวจ
  role คือ ${WORKER_ROLES.join(", ")} model ใส่ "${store.config().workerModel}" ทุกงาน งานยากให้แตกเป็นขั้นที่ชัดเจน งานที่แก้ไฟล์เดียวกันต้องต่อคิวด้วย after
- สร้าง worker หนึ่งตัวต่อหนึ่งงานย่อยด้วย Agent tool: subagent_type "${WORKER}", model ตามแผน, description "w1 <ชื่องาน>" ใส่ instructions, accept และ path เต็มของโฟลเดอร์งานในคำสั่ง พร้อมกันไม่เกิน ${store.teamSize()} ตัว worker แตกทีมย่อยเองได้ถ้างานใหญ่
- worker เสร็จแล้วให้ตรวจด้วย subagent_type "${REVIEWER}", model "${store.config().reviewerModel}", description "ตรวจ w1" บอก accept และ path ไม่ผ่านให้สร้าง worker w1 ใหม่แก้ตามเหตุผล ไม่ผ่าน 3 ครั้งให้ escalate
- ปิดงานได้ต่อเมื่อทุกงานย่อยผ่านการตรวจแล้ว ห้ามใช้ agent ชนิดอื่นหรือ teammate`;

/** สั่งให้สร้างผู้ตรวจเป้าหมาย ใช้ทั้งในคำสั่งงานแรกและตอนที่ปิดงานโดยยังไม่มีผลตรวจ */
const askGoal = () => `${REVIEWER}, model "${store.config().reviewerModel}", description "ตรวจ goal"`;

const reach = (p: store.Project, t: store.Task) => `
- ก่อนวางแผนอ่านบทเรียนใน ${join(p.path, ".stili", "memory.md")} ถ้ามี
- เมื่อทุกงานย่อยผ่านแล้ว ก่อนตอบ done ให้สร้าง ${askGoal()} คำสั่งคือข้อความระหว่าง <goal> ทั้งก้อนแบบคำต่อคำ (ไม่ต้องใส่แท็ก) ต่อด้วย path โฟลเดอร์งาน ${t.ws?.dir ?? p.path} และข้อความที่ผู้ใช้สั่งเพิ่มภายหลังถ้ามี
<goal>
${goalBrief(t, "ดู git log และ git diff ในโฟลเดอร์งาน")}
</goal>`;

const loose = () => `- คุณคือ Orchestrator: อ่านโค้ด แบ่งงาน แล้วใช้ Agent tool สร้าง subagent ทำแต่ละส่วน พร้อมกันไม่เกิน ${store.teamSize()} ตัว ตั้ง parameter model ของ Agent tool เป็น "${store.config().workerModel}" ตั้ง description ว่า "ลูกทีม 1: <งาน>" ห้ามให้สองตัวแก้ไฟล์เดียวกัน และบอก path เต็มของโฟลเดอร์งานในคำสั่งของทุกตัว
- ทำครบแล้วใช้ subagent อีกตัว description "ผู้ตรวจ" ตั้ง parameter model เป็น "${store.config().reviewerModel}" ตรวจเทียบกับคำสั่งงานโดยรันและอ่านผลจริง ไม่ผ่านให้แก้`;

/** ข้อความแรกที่ส่งเข้า terminal */
export function brief(p: store.Project, t: store.Task): string {
  if (t.adopted) return t.body;
  return `งาน ${store.taskKey(p, t)}: ${t.title}

${t.body}${extras(t)}

# วิธีทำ
- ${where(t.ws)}
- สร้าง subagent แบบ background (run_in_background: true) เสมอ แล้วรอรายงาน ผู้ใช้คุยกับแชตนี้และสั่งจากบอร์ดได้ระหว่างนั้น
${t.orchestrated && !t.syncing ? orchestrate(t.ws?.dir ?? p.path) + (looping(t) ? reach(p, t) : "") : loose()}${t.interview ? `\n- ${INTERVIEW}` : ""}
- เรื่องที่เดาได้ให้เดาแล้วบอกใน summary

${ending}`;
}

/** คำสั่งงานให้ session ที่ยังไม่เคยเห็นการ์ดใบนี้ ซึ่งเคยเริ่มไปแล้ว */
export function resume(p: store.Project, t: store.Task, more: string): string {
  // ตัวใหม่ไม่เคยเห็นผลตรวจ ถ้ารอบใหม่ยังไม่ได้วางแผนต้องบอกซ้ำ
  const missing = looping(t) ? unplanned(t) : null;
  return `${brief(p, t)}

# งานนี้เคยเริ่มแล้ว
ดู git status และ git log ในโฟลเดอร์งานก่อน แล้วทำต่อจากที่ค้าง${t.summary?.result ? `\nคำตอบล่าสุด:\n${t.summary.result.slice(-1500)}` : ""}${missing ? `\n\n${missing}` : ""}${more ? `\n\n${more}` : ""}`;
}

/** ข้อความต่อจากเดิม session อาจผ่านงานอื่นมาแล้ว จึงบอกโฟลเดอร์ซ้ำ */
export const again = (p: store.Project, t: store.Task, text: string) =>
  t.adopted ? text : `เรื่องงาน ${store.taskKey(p, t)}: ${t.title}\n${text}\n\n(${where(t.ws)})\n${ending}`;

interface Context {
  deps: Partial<Deps>;
  changed: () => void;
  notify: (text: string) => void;
  say: (sessionId: string, text: string) => void;
  /** ผู้ตรวจเป้าหมายตัวล่าสุดที่จบหลังงานรอบล่าสุด */
  judged?: (sessionId: string) => { agent: string; report: string } | null;
}

/** อ่านคำตอบที่จบรอบใน terminal แล้วย้ายการ์ดตามผล */
export async function settle(ctx: Context, task: store.Task, last: string): Promise<void> {
  const p = store.project(task.projectId);
  if (!p) return;
  const sid = task.session;
  // ระหว่างรอคำสั่งตรวจหรือ gh ผู้ใช้อาจลากการ์ดออกไปแล้ว
  const still = () => {
    const now = store.findTask(task.id);
    return now?.session === sid && (now?.status === "running" || now?.awaiting === "cli");
  };
  const move = (patch: Partial<store.Task>) => {
    if (!still()) return false;
    store.updateTask(task.id, patch);
    ctx.changed();
    return true;
  };
  const stuck = (reason: string, awaiting?: "cli", patch: Partial<store.Task> = {}) => {
    if (move({ ...patch, status: "escalated", reason, awaiting })) ctx.notify(`ต้องให้คนดู: ${task.title}`);
  };
  const v = parseVerdict(last);
  const summary = (result: string) => ({ doing: "-", result: result || "(ไม่มีข้อความ)", failed: "-" });
  if (v && v.action !== "wait" && task.waitErrors) move({ waitErrors: undefined });
  if (v?.action === "needs_info") return stuck(`ต้องการข้อมูลเพิ่ม (ตอบในช่องข้อความ)\n${v.questions.map((q) => `- ${q}`).join("\n")}`, "cli");
  if (v?.action === "escalate") return stuck(v.reason, "cli");
  if (v?.action !== "done" && v?.action !== "wait") {
    move({ summary: summary(last) });
    return stuck("claude จบรอบโดยยังไม่สรุปงาน ดูคำตอบล่าสุดแล้วส่งข้อความต่อ หรือคุยต่อใน terminal", "cli");
  }
  const now = store.findTask(task.id);
  if (now?.orchestrated && !now.syncing) {
    const left = now.steps?.filter((s) => s.status !== "done") ?? [];
    if (!now.steps?.length || left.length) {
      const reason = now.steps?.length ? `งานย่อยที่ยังไม่ผ่านการตรวจ: ${left.map((s) => `${s.id} ${s.title}`).join(", ")}` : "ยังไม่มีแผนและยังไม่มี worker";
      const round = task.round + 1;
      if (round >= MAX_CHECKS) return stuck(reason, "cli");
      if (move({ status: "running", round, awaiting: undefined })) ctx.say(sid!, again(p, task, `ยังปิดงานไม่ได้ ${reason} ให้ worker ทำและ ${REVIEWER} ตรวจให้ครบก่อน`));
      return;
    }
  }
  try {
    if (v.action === "wait") {
      if (!still()) return;
      const now = store.findTask(task.id)!;
      const d = decide(p, now, v);
      if (d.kind === "escalate") return stuck(d.reason, "cli", d.patch);
      // การ์ดที่รออยู่ในคิวไม่กัน session จึงรับงานอื่นได้
      if (d.kind === "wait") { move(d.patch); return; }
      const running = { ...d.patch, status: "running" as const, awaiting: undefined, reason: undefined };
      if (d.kind === "retry") {
        if (move(running)) ctx.say(sid!, again(p, now, d.text));
        return;
      }
      const r = await rejoin(p, { wait: d.wait, waited: d.patch.waited }, now.ws!);
      // รวมแล้ว from ต้องตรงกับ worktree แม้การ์ดถูกย้ายไประหว่างนั้น
      store.updateTask(task.id, { ws: r.ws });
      if (move(running)) ctx.say(sid!, again(p, { ...now, ws: r.ws }, r.text));
      return;
    }
    const results: string[] = [];
    let checks = task.checks;
    const ws = task.ws;
    // จำก่อนรันคำสั่งตรวจ ไฟล์ที่คำสั่งตรวจทิ้งไว้ไม่นับเป็นความคืบหน้า
    let tree = "";
    if (ws?.branch && looping(task)) {
      tree = await git.tree(ws);
      if (!still()) return;
    }
    if (ws?.branch) {
      const given = ((v as { checks?: unknown }).checks ?? []) as unknown[];
      // ของรอบก่อนด้วย ตอนแก้ PR claude อาจไม่ส่งมาซ้ำ
      checks = [...new Set([...(task.checks ?? []), ...given.filter((c): c is string => typeof c === "string" && !!c.trim())])].slice(0, 5);
      for (const command of checks) {
        if (blockedCommand(command, { root: ws.dir, place: task.place })) continue;
        const r = await runShell(command, ws.dir, task.id);
        if (!still()) return;
        if (r.ok) { results.push(`\`${command}\` ผ่าน`); continue; }
        const round = task.round + 1;
        if (round >= MAX_CHECKS) return stuck(`คำสั่งตรวจ \`${command}\` ไม่ผ่าน ${round} ครั้ง\n${r.output.slice(-500)}`, "cli");
        if (move({ status: "running", round, awaiting: undefined })) ctx.say(sid!, again(p, task, `คำสั่งตรวจ \`${command}\` ที่ stili รันเองไม่ผ่าน แก้ให้ผ่าน:\n${r.output}`));
        return;
      }
    }
    let loops: store.Task["loops"];
    const current = store.findTask(task.id);
    if (current?.orchestrated && looping(current)) {
      const found = ctx.judged?.(sid!);
      const fresh = found && !current.loops?.some((l) => l.agent === found.agent);
      const verdict = fresh ? parseReview(found.report) : null;
      if (!verdict) {
        const reason = "ยังไม่มีผลตรวจ goal";
        // คำสั่งตรวจอาจใช้ round ไปแล้ว ครั้งแรกของแต่ละรอบเป้าหมายจึงเริ่มนับใหม่ ได้ครั้งเดียวจึงไม่วน
        const asked = current.loops?.length ?? 0;
        const round = current.goalAsked === asked ? task.round + 1 : 1;
        if (round >= MAX_CHECKS) return stuck(reason, "cli");
        if (move({ status: "running", round, goalAsked: asked, awaiting: undefined }))
          ctx.say(sid!, again(p, task, `ยังปิดงานไม่ได้ ${reason} ให้สร้าง ${askGoal()} ด้วยคำสั่งด้านล่างทั้งก้อน แล้วค่อยตอบ done\n\n${goalBrief(current, v.summary)}`));
        return;
      }
      // รอบหน้าเทียบกับสภาพหลังคำสั่งตรวจ ของที่มันทิ้งไว้จึงไม่ดูเหมือนทีมทำเพิ่ม
      const after = await git.tree(ws!);
      if (!still()) return;
      const r = judge(p, store.findTask(task.id)!, verdict, tree, found!.agent, after);
      loops = r.loops;
      if (r.next === "stop") return stuck(r.text, "cli", { loops });
      if (r.next === "again") {
        if (move({ status: "running", round: 0, awaiting: undefined, reason: undefined, loops }))
          ctx.say(sid!, again(p, task, `${r.text} เขียนแผนใหม่ที่ .stili/plan.json โดยงานใหม่ใช้ id ไม่ซ้ำของเดิม คงงานที่ผ่านแล้วไว้ในแผน`));
        return;
      }
      // บันทึกก่อน เพื่อให้ PR แสดงรอบที่ทำมา
      if (!move({ loops })) return;
    }
    const done = { syncing: false, summary: summary(v.summary), results, checks, awaiting: undefined, reason: undefined };
    let patch: Partial<store.Task> = { ...done, status: "done" };
    const batched = !!ws?.branch && !task.prUrl && store.batching(p);
    if (ws?.branch && !batched) {
      if (!(await git.commit(ws, v.title, v.summary))) patch.reason = "ไม่มีอะไรต้อง merge อ่านคำตอบแล้วกดปิดงาน";
      else if (task.prUrl || (await git.hasRemote(ws.dir))) {
        const body = [
          `## ทำอะไร\n${v.summary}`,
          `## ผลตรวจ (stili รันเอง)\n${results.map((r) => `- ${r}`).join("\n") || "- ไม่มีคำสั่งตรวจในโปรเจกต์นี้"}`,
          `## ความเสี่ยงและการย้อน\n${v.risk ?? "ไม่ได้ระบุ"}\n\nย้อนได้ด้วยการ revert PR นี้`,
        ].join("\n\n") + decisions(store.findTask(task.id)!);
        if (!still()) return;
        patch = { ...done, status: "pr", prUrl: await (ctx.deps.openPr ?? git.openPr)(ws, task, v.title, body) };
      }
    }
    if (batched) {
      const body = `## ทำอะไร\n${v.summary}\n\n## ความเสี่ยง\n${v.risk ?? "ไม่ได้ระบุ"}`;
      if (!still()) return;
      patch = { ...done, ...(await settleCard(p, task, ws!, v.title, body)) };
    }
    if (!move(patch)) return;
    openFound(p, task, v.found);
    ctx.notify(`เสร็จแล้ว: ${task.title}`);
    ctx.changed();
  } catch (e) {
    stuck((e as Error).message, "cli");
  }
}

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClaudeAgent, type AgentEvent, type AgentLike, type AgentOptions, type ToolReply, type ToolRequest } from "./agent";
import * as git from "./git";
import { decide } from "./policy";
import { intro, system } from "./prompts";
import * as store from "./store";
import type { Member } from "./teams";
import { parseVerdict, type Verdict } from "./verdict";

export interface Pending { id: string; taskId: string; role: string; tool: string; input: any }
export interface Deps {
  agent: (o: AgentOptions) => AgentLike;
  prepare: typeof git.prepare;
  openPr: typeof git.openPr;
  emit: (type: string, data: unknown) => void;
}
const defaults: Deps = { agent: (o) => new ClaudeAgent(o), prepare: git.prepare, openPr: git.openPr, emit: () => {} };

export type AgentState = "busy" | "idle" | "waiting" | "paused";
const MAX_STEPS = 12;

/** รันงานหนึ่งงาน: หัวหน้าทีมตัดสิน server ส่งงานให้ลูกทีมพร้อมกัน จบตามที่ทีมตั้งไว้ */
export class Run {
  private agents = new Map<string, AgentLike>();
  private pending = new Map<string, Pending & { resolve: (r: ToolReply) => void }>();
  private stopped: string | null = null;
  private activeMs = 0;
  private seq = 0;
  private deps: Deps;
  private ws: store.Workspace | null = null;

  constructor(readonly task: store.Task, readonly project: store.Project, deps: Partial<Deps> = {}) {
    this.deps = { ...defaults, ...deps };
  }

  private get members() { return this.task.team.members; }
  private get lead() { return this.members.find((m) => m.lead)!; }
  private member(key: string): Member | undefined { return this.members.find((m) => m.id === key || m.name === key); }

  get questions(): Pending[] {
    return [...this.pending.values()].map(({ resolve, ...p }) => p);
  }
  states(): Record<string, AgentState> {
    return Object.fromEntries(this.members.map(({ id }) => {
      const a = this.agents.get(id);
      const waiting = [...this.pending.values()].some((p) => p.role === id);
      return [id, waiting ? "waiting" : a?.busy ? "busy" : a?.paused ? "paused" : "idle"];
    }));
  }

  private log(e: AgentEvent) {
    const entry = { ...e, at: Date.now(), taskId: this.task.id };
    const logs = join(store.stiliDir(this.project), "logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(join(logs, `${this.task.id}.jsonl`), JSON.stringify(entry) + "\n");
    this.deps.emit("event", entry);
  }

  private agent(id: string): AgentLike {
    let a = this.agents.get(id);
    if (!a) {
      const m = this.member(id)!;
      a = this.deps.agent({
        role: id, cwd: this.ws!.dir, model: m.model, compact: store.config().compact,
        system: system(m, this.members, this.task.place), resume: this.task.sessions[id],
        onSession: (sid) => this.update({ sessions: { ...this.task.sessions, [id]: sid } }),
        onEvent: (e) => this.log(e),
        onTool: (r) => this.tool(m, r),
      });
      this.agents.set(id, a);
    }
    return a;
  }

  private tool(m: Member, { tool, input }: ToolRequest): Promise<ToolReply> {
    const d = decide(tool, input, { root: this.ws!.dir, canEdit: m.canEdit, place: this.task.place });
    if (d === "allow") return Promise.resolve({ behavior: "allow", updatedInput: input });
    if (d === "deny") return Promise.resolve({ behavior: "deny", message: "บทบาทนี้ไม่มีสิทธิ์แก้ไฟล์" });
    return new Promise((resolve) => {
      const id = `${this.task.id}-${++this.seq}`;
      this.pending.set(id, { id, taskId: this.task.id, role: m.id, tool, input, resolve });
      this.deps.emit("question", { id, task: this.task.title });
    });
  }

  answer(id: string, a: { allow: boolean; answers?: Record<string, string>; message?: string }): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    p.resolve(
      a.allow
        ? { behavior: "allow", updatedInput: p.tool === "AskUserQuestion" ? { ...p.input, answers: a.answers ?? {} } : p.input }
        : { behavior: "deny", message: a.message || "ผู้ใช้ไม่อนุมัติ" },
    );
    this.deps.emit("state", {});
    return true;
  }

  say(id: string, text: string) {
    if (!this.ws) throw new Error("กำลังเตรียมโฟลเดอร์งาน ลองใหม่อีกครั้ง");
    if (!this.member(id)) throw new Error("ไม่พบสมาชิก");
    this.agent(id).say(text);
  }
  interrupt(id: string) {
    this.agents.get(id)?.interrupt();
    for (const p of this.questions) if (p.role === id) this.answer(p.id, { allow: false, message: "ผู้ใช้สั่งหยุด" });
  }
  stop(reason = "ผู้ใช้สั่งหยุด") {
    this.stopped ??= reason;
    for (const p of this.questions) this.answer(p.id, { allow: false, message: reason });
    for (const a of this.agents.values()) a.kill();
  }

  private async turn(id: string, text: string): Promise<string> {
    if (this.stopped) throw new Error(this.stopped);
    return this.agent(id).ask(text);
  }

  private update(patch: Partial<store.Task>) {
    Object.assign(this.task, store.updateTask(this.task.id, patch));
    this.deps.emit("state", {});
  }

  private note(text: string) {
    this.log({ role: this.lead.id, kind: "text", text });
  }

  private finish(status: store.Status, patch: Partial<store.Task> = {}) {
    this.update({ status, ...patch });
    const what = status === "pr" ? `push และเปิด PR แล้ว ${this.task.prUrl}`
      : status === "done" ? (this.task.ws?.branch ? `เสร็จ งานอยู่ใน branch ${this.task.ws.branch}` : "เสร็จ")
      : `${status} ${patch.reason ?? ""}`;
    this.note(`จบงาน: ${what}`);
    const s = this.task.summary;
    store.remember(
      this.project,
      `## ${new Date().toISOString().slice(0, 10)} ${this.task.title}\nผล: ${status} ${this.task.prUrl ?? patch.reason ?? ""}` +
        (s?.failed && s.failed !== "-" ? `\nลองแล้วไม่เวิร์ค: ${s.failed}` : ""),
    );
  }

  /** ปิดงานที่ผ่านแล้ว: commit หรือเปิด PR ตามทีม ส่วนโฟลเดอร์จริงปล่อยไว้ให้ผู้ใช้ */
  private async deliver(title: string, summary: string, byLead = true) {
    // ข้อความที่ผู้ใช้สั่งลูกทีมตรง ๆ อาจยังทำอยู่
    while (!this.stopped && [...this.agents.values()].some((a) => a.busy)) await Bun.sleep(100);
    if (this.stopped) throw new Error(this.stopped);
    if (this.task.place === "folder") return this.finish("done");
    // คุยกับลูกทีมตรง ๆ หัวหน้ายังไม่ได้ตรวจ จึงไม่เปิด PR ใหม่
    if (this.task.prUrl || (byLead && this.task.team.finish === "pr")) {
      const url = await this.deps.openPr(this.ws!, this.task, title, summary);
      return this.finish("pr", { prUrl: url });
    }
    const changed = await git.commit(this.ws!, title, summary);
    if (!changed) this.note("ไม่มีไฟล์ที่เปลี่ยน");
    this.finish("done");
  }

  private async dispatch(v: Extract<Verdict, { action: "dispatch" }>): Promise<string> {
    const jobs = new Map<string, string[]>();
    const unknown: string[] = [];
    for (const t of v.tasks) {
      const m = this.member(t.to);
      if (!m || m.lead) unknown.push(t.to);
      else jobs.set(m.id, [...(jobs.get(m.id) ?? []), t.instructions]);
    }
    const reports = await Promise.all([...jobs].map(async ([id, list]) => {
      const name = this.member(id)!.name;
      try {
        return `## ${name} (${id}) รายงาน\n${await this.turn(id, list.join("\n\n"))}`;
      } catch (e) {
        if (this.stopped) throw e;
        this.agents.get(id)?.kill();
        this.agents.delete(id);
        return `## ${name} (${id}) ทำงานล้มเหลว\n${(e as Error).message}`;
      }
    }));
    if (unknown.length) reports.push(`ไม่มีลูกทีมชื่อ: ${unknown.join(", ")}`);
    return reports.join("\n\n");
  }

  /** หัวหน้าสั่งงานวนไปจนกว่าจะ done หรือ escalate */
  private async teamLoop(first: string) {
    const { maxRounds } = this.task.team;
    let next = first;
    let badReplies = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      const v = parseVerdict(await this.turn(this.lead.id, next));
      if (!v) {
        if (++badReplies > 1) return this.finish("escalated", { reason: `${this.lead.name} ตอบผิดรูปแบบ` });
        next = "อ่านคำสั่งไม่ได้ จบคำตอบด้วยบล็อก ```json ตามรูปแบบที่กำหนด";
        continue;
      }
      if (v.action === "escalate") return this.finish("escalated", { reason: v.reason });
      if (v.action === "done") return this.deliver(v.title, v.summary);
      // นับรอบเฉพาะตอนมีคนแก้ไฟล์ การปรึกษาอย่างเดียวไม่นับ
      const edits = v.tasks.some((t) => this.member(t.to)?.canEdit);
      if (edits) {
        if (this.task.round >= maxRounds) return this.finish("escalated", { reason: `ทำครบ ${maxRounds} รอบแล้วยังไม่ผ่าน` });
        this.update({ round: this.task.round + 1 });
      }
      next = `${await this.dispatch(v)}\n\nตรวจผลด้วยตัวเอง`;
    }
    this.finish("escalated", { reason: `เกิน ${MAX_STEPS} ขั้นโดยยังไม่จบ` });
  }

  async start(tickMs = 1000): Promise<void> {
    const { maxMinutes } = this.task.team;
    // เวลาที่รอคนตอบหรือรอคำสั่งต่อไม่นับรวมเพดาน
    const timer = setInterval(() => {
      if (this.pending.size === 0 && ![...this.agents.values()].some((a) => a.paused)) this.activeMs += tickMs;
      if (this.activeMs >= maxMinutes * 60_000) this.stop(`เกินเพดาน ${maxMinutes} นาที`);
    }, tickMs);
    try {
      const followup = this.task.followup;
      this.update({ status: "running", reason: undefined, followup: undefined, round: 0 });
      this.ws = await this.deps.prepare(this.project, this.task);
      this.update({ ws: this.ws });

      const solo = this.members.length === 1;
      const target = this.member(followup?.member ?? "") ?? this.lead;
      const said = followup?.text;
      if (said) this.log({ role: target.id, kind: "user", text: said });
      // คุยต่อโดยไม่มี session เดิม ต้องเล่างานให้ฟังใหม่
      const first = !said ? intro(this.task, store.memory(this.project))
        : this.task.sessions[target.id] ? said
        : `${intro(this.task, store.memory(this.project))}\n\n# ข้อความจากผู้ใช้\n${said}`;

      if (solo || !target.lead) {
        const reply = await this.turn(target.id, first);
        await this.deliver(this.task.title, reply.slice(0, 2000), target.lead);
      } else await this.teamLoop(first);
    } catch (e) {
      const byUser = this.stopped === "ผู้ใช้สั่งหยุด";
      this.finish(byUser ? "stopped" : "escalated", { reason: this.stopped ?? (e as Error).message });
    } finally {
      clearInterval(timer);
      for (const a of this.agents.values()) a.kill();
      this.pending.clear();
    }
  }
}

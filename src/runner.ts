import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClaudeAgent, type AgentEvent, type AgentLike, type AgentOptions, type ToolReply, type ToolRequest } from "./agent";
import * as git from "./git";
import { decide, type Role } from "./policy";
import { intro, SYSTEM } from "./prompts";
import * as store from "./store";
import { parseVerdict } from "./verdict";

export interface Pending { id: string; taskId: string; role: Role; tool: string; input: any }
export interface Deps {
  agent: (o: AgentOptions) => AgentLike;
  prepare: typeof git.prepare;
  openPr: typeof git.openPr;
  emit: (type: string, data: unknown) => void;
}
const defaults: Deps = { agent: (o) => new ClaudeAgent(o), prepare: git.prepare, openPr: git.openPr, emit: () => {} };

const MAX_STEPS = 12;

/** รันงานหนึ่งงาน: Orchestrator ตัดสิน, server ส่งต่อให้ Worker/Advisor, จบที่ draft PR หรือ escalate */
export class Run {
  private agents = new Map<Role, AgentLike>();
  private pending = new Map<string, Pending & { resolve: (r: ToolReply) => void }>();
  private stopped: string | null = null;
  private activeMs = 0;
  private seq = 0;
  private deps: Deps;
  private dir = "";

  constructor(readonly task: store.Task, readonly project: store.Project, deps: Partial<Deps> = {}) {
    this.deps = { ...defaults, ...deps };
  }

  get questions(): Pending[] {
    return [...this.pending.values()].map(({ resolve, ...p }) => p);
  }
  states(): Record<Role, string> {
    const of = (r: Role) =>
      [...this.pending.values()].some((p) => p.role === r) ? "waiting" : this.agents.get(r)?.busy ? "busy" : "idle";
    return { orchestrator: of("orchestrator"), worker: of("worker"), advisor: of("advisor") };
  }

  private log(e: AgentEvent) {
    const entry = { ...e, at: Date.now(), taskId: this.task.id };
    const logs = join(store.stiliDir(this.project), "logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(join(logs, `${this.task.id}.jsonl`), JSON.stringify(entry) + "\n");
    this.deps.emit("event", entry);
  }

  private agent(role: Role): AgentLike {
    let a = this.agents.get(role);
    if (!a) {
      const c = store.config();
      a = this.deps.agent({
        role, cwd: this.dir, model: c.models[role], compact: c.compact, system: SYSTEM[role],
        onEvent: (e) => this.log(e),
        onTool: (r) => this.tool(role, r),
      });
      this.agents.set(role, a);
    }
    return a;
  }

  private tool(role: Role, { tool, input }: ToolRequest): Promise<ToolReply> {
    const d = decide(tool, input, { root: this.dir, role });
    if (d === "allow") return Promise.resolve({ behavior: "allow", updatedInput: input });
    if (d === "deny") return Promise.resolve({ behavior: "deny", message: "บทบาทนี้ไม่มีสิทธิ์แก้ไฟล์" });
    return new Promise((resolve) => {
      const id = `${this.task.id}-${++this.seq}`;
      this.pending.set(id, { id, taskId: this.task.id, role, tool, input, resolve });
      this.deps.emit("question", { id });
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

  say(role: Role, text: string) {
    if (!this.dir) throw new Error("กำลังเตรียม worktree");
    this.agent(role).say(text);
  }
  interrupt(role: Role) {
    this.agents.get(role)?.interrupt();
    for (const p of this.questions) if (p.role === role) this.answer(p.id, { allow: false, message: "ผู้ใช้สั่งหยุด" });
  }
  stop(reason = "ผู้ใช้สั่งหยุด") {
    this.stopped ??= reason;
    for (const p of this.questions) this.answer(p.id, { allow: false, message: reason });
    for (const a of this.agents.values()) a.kill();
  }

  private async turn(role: Role, text: string): Promise<string> {
    if (this.stopped) throw new Error(this.stopped);
    return this.agent(role).ask(text);
  }

  private update(patch: Partial<store.Task>) {
    Object.assign(this.task, store.updateTask(this.task.id, patch));
    this.deps.emit("state", {});
  }

  private finish(status: store.Status, patch: Partial<store.Task>) {
    this.update({ status, ...patch });
    this.log({ role: "orchestrator", kind: "text", text: `จบงาน: ${status === "pr" ? `server commit, push และเปิด draft PR แล้ว ${patch.prUrl}` : `${status} ${patch.reason ?? ""}`}` });
    const s = this.task.summary;
    store.remember(
      this.project,
      `## ${new Date().toISOString().slice(0, 10)} ${this.task.title}\nผล: ${status} ${patch.prUrl ?? patch.reason ?? ""}` +
        (s?.failed ? `\nลองแล้วไม่เวิร์ค: ${s.failed}` : ""),
    );
  }

  async start(tickMs = 1000): Promise<void> {
    const { maxMinutes, maxRounds } = store.config();
    // เวลาที่รอคนตอบไม่นับรวมเพดาน
    const timer = setInterval(() => {
      if (this.pending.size === 0) this.activeMs += tickMs;
      if (this.activeMs >= maxMinutes * 60_000) this.stop(`เกินเพดาน ${maxMinutes} นาที`);
    }, tickMs);
    try {
      this.update({ status: "running", round: 0, reason: undefined, prUrl: undefined });
      const ws = await this.deps.prepare(this.project, this.task);
      this.dir = ws.dir;
      this.update({ branch: ws.branch });

      let next = intro(this.task, store.memory(this.project));
      let badReplies = 0;
      for (let step = 0; step < MAX_STEPS; step++) {
        const v = parseVerdict(await this.turn("orchestrator", next));
        if (!v) {
          if (++badReplies > 1) return this.finish("escalated", { reason: "Orchestrator ตอบผิดรูปแบบ" });
          next = "อ่านคำสั่งไม่ได้ จบคำตอบด้วยบล็อก ```json ตามรูปแบบที่กำหนด";
          continue;
        }
        if (v.action === "escalate") return this.finish("escalated", { reason: v.reason });
        if (v.action === "done") {
          const url = await this.deps.openPr(ws, this.task, v.title, v.summary);
          return this.finish("pr", { prUrl: url });
        }
        if (v.action === "advise") {
          next = `Advisor ตอบ:\n${await this.turn("advisor", v.question)}`;
          continue;
        }
        if (this.task.round >= maxRounds) return this.finish("escalated", { reason: `แก้ครบ ${maxRounds} รอบแล้วยังไม่ผ่าน` });
        this.update({ round: this.task.round + 1 });
        next = `Worker รายงาน (รอบ ${this.task.round}/${maxRounds}):\n${await this.turn("worker", v.instructions)}\n\nตรวจผลด้วยตัวเอง`;
      }
      this.finish("escalated", { reason: `เกิน ${MAX_STEPS} ขั้นโดยยังไม่จบ` });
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

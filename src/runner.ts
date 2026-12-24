import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAgent, RateLimited, childEnv, type AgentEvent, type AgentLike, type AgentOptions, type ToolReply, type ToolRequest } from "./agent";
import { settleCard, type OpenBatchPr, decisions } from "./batch";
import * as git from "./git";
import { blockedCommand } from "./guard";
import { assess, what, type Judge, NOBODY } from "./permission";
import { decide, safeCommand } from "./policy";
import { INTERVIEW, intro, review, system } from "./prompts";
import * as store from "./store";
import type { Member } from "./teams";
import { ownText, rejoin } from "./waiting";
import { parseReview, parseVerdict, type Verdict } from "./verdict";

export interface Pending { id: string; taskId: string; role: string; tool: string; input: any; note?: string }
export interface Deps {
  agent: (o: AgentOptions) => AgentLike;
  prepare: typeof git.prepare;
  openPr: typeof git.openPr;
  merged: typeof git.merged;
  openBatchPr?: OpenBatchPr;
  emit: (type: string, data: unknown) => void;
  /** model ที่ Permission agent ใช้ ไม่ระบุ = claude จริง */
  judge?: Judge;
}
const defaults: Deps = { agent: (o) => new ClaudeAgent(o), prepare: git.prepare, openPr: git.openPr, merged: git.merged, emit: () => {} };

export type AgentState = "busy" | "idle" | "waiting" | "paused";
const CHECK_TIMEOUT_MS = 10 * 60_000;
export const CONTINUE = "งานถูกพักไป (ติด limit หรือถูกหยุด) ตอนนี้ทำต่อได้ ทำงานต่อจากที่ค้างไว้";
export const SHUTDOWN = "server ปิด";

export async function runShell(command: string, dir: string, id: string, running?: Set<ReturnType<typeof Bun.spawn>>): Promise<{ ok: boolean; output: string }> {
  const file = join(tmpdir(), `stili-check-${id}.log`);
  const out = Bun.file(file);
  await Bun.write(out, "");
  const p = Bun.spawn(["sh", "-c", `{ ${command}\n} 2>&1`], {
    cwd: dir, env: childEnv(), stdin: "ignore", stdout: out, stderr: "ignore", timeout: CHECK_TIMEOUT_MS,
  });
  running?.add(p);
  const code = await p.exited;
  running?.delete(p);
  const output = readFileSync(file, "utf8").slice(-2000);
  rmSync(file, { force: true });
  return { ok: code === 0, output };
}

export interface Work { target: Member; first: string; said?: string; resumed: boolean; solo: boolean }

/** รันงานหนึ่งงาน: หัวหน้าทีมตัดสิน server ส่งงานให้ลูกทีมพร้อมกัน จบตามที่ทีมตั้งไว้ */
export class Run {
  protected agents = new Map<string, AgentLike>();
  private pending = new Map<string, Pending & { resolve: (r: ToolReply) => void }>();
  protected stopped: string | null = null;
  private activeMs = 0;
  private seq = 0;
  protected deps: Deps;
  protected ws: store.Workspace | null = null;
  protected canAsk = false;
  private edited = false;
  private failures = 0;
  /** มี agent ตอบแล้วอย่างน้อยหนึ่งครั้ง */
  private replied = false;
  private lastFailure = "";
  private checking = new Set<ReturnType<typeof Bun.spawn>>();

  constructor(readonly task: store.Task, readonly project: store.Project, deps: Partial<Deps> = {}) {
    this.deps = { ...defaults, ...deps };
  }

  protected get members() { return this.task.team.members; }
  protected get lead() { return this.members.find((m) => m.lead)!; }
  /** โฟลเดอร์ที่สมาชิกคนนี้ทำงาน */
  protected dirOf(_id: string): string { return this.ws!.dir; }
  protected systemOf(m: Member): string { return system(m, this.task.team, this.task.place); }
  protected member(key: string): Member | undefined { return this.members.find((m) => m.id === key || m.name === key); }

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

  /** คำสั่งตรวจที่ stili กำลังรันเอง */
  private verifying?: { command: string; since: number };
  /** เครื่องมือล่าสุดของแต่ละคน ลบเมื่อได้ผลกลับ เหลืออยู่แปลว่ายังรันไม่เสร็จ */
  private using = new Map<string, { text: string; since: number }>();

  /** หนึ่งบรรทัดบอกว่าการ์ดนี้ติดอยู่กับอะไร */
  doing(now = Date.now()): string {
    const took = (since: number) => { const s = Math.round((now - since) / 1000); return s < 60 ? `${s} วิ` : `${Math.floor(s / 60)} นาที`; };
    if (this.pending.size) return "รอคุณตอบ";
    if (this.verifying) return `stili กำลังตรวจ: ${this.verifying.command.slice(0, 80)} · ${took(this.verifying.since)}`;
    const busy = Object.entries(this.states()).filter(([, state]) => state === "busy").map(([id]) => {
      const tool = this.using.get(id), name = this.member(id)?.name ?? id;
      return tool ? `${name} รัน ${tool.text} · ${took(tool.since)}` : `${name} กำลังคิด`;
    });
    return busy.join(" | ") || "รอผลงานเบื้องหลัง";
  }

  protected log(e: AgentEvent) {
    if (e.kind === "tool") this.using.set(e.role, { text: e.text.replace(/\s+/g, " ").slice(0, 80), since: Date.now() });
    else if (e.kind === "output" || e.kind === "text") this.using.delete(e.role);
    const entry = { ...e, at: Date.now(), taskId: this.task.id };
    const logs = join(store.stiliDir(this.project), "logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(join(logs, `${this.task.id}.jsonl`), JSON.stringify(entry) + "\n");
    this.deps.emit("event", entry);
  }

  protected agent(id: string): AgentLike {
    let a = this.agents.get(id);
    if (!a) {
      const m = this.member(id)!;
      a = this.deps.agent({
        role: id, cwd: this.dirOf(id), model: m.model, compact: store.config().compact,
        system: this.systemOf(m), resume: this.task.sessions[id],
        onSession: (sid) => this.update({ sessions: { ...this.task.sessions, [id]: sid } }),
        onEvent: (e) => this.log(e),
        onTool: (r) => this.tool(m, r),
      });
      this.agents.set(id, a);
    }
    return a;
  }

  private tool(m: Member, { tool, input }: ToolRequest): Promise<ToolReply> {
    const allowAll = this.task.team.allowAll !== false;
    const ctx = { root: this.dirOf(m.id), canEdit: m.canEdit, place: this.task.place, allowAll, uploads: join(store.stiliDir(this.project), "uploads") };
    // allow all: Permission agent ตัดสินแทน ส่วนคำถามถึงผู้ใช้ไปถึงคนเสมอ
    if (allowAll && tool !== "AskUserQuestion") return this.permit(m, tool, input, ctx);
    const d = decide(tool, input, ctx);
    if (d === "allow") return Promise.resolve({ behavior: "allow", updatedInput: input });
    if (d === "deny") {
      this.log({ role: m.id, kind: "output", text: "stili ปฏิเสธ: บทบาทนี้ไม่มีสิทธิ์แก้ไฟล์" });
      return Promise.resolve({ behavior: "deny", message: "stili ปฏิเสธ: บทบาทนี้ไม่มีสิทธิ์แก้ไฟล์" });
    }
    if (tool === "AskUserQuestion" && allowAll) {
      if (!(m.lead && this.canAsk)) return Promise.resolve({ behavior: "deny", message: "ไม่มีคนรอตอบ ตัดสินใจเองแล้วบอกสมมติฐานในรายงาน" });
      this.canAsk = false;
    }
    return this.askUser(m, tool, input);
  }

  private async permit(m: Member, tool: string, input: any, ctx: Parameters<typeof decide>[2]): Promise<ToolReply> {
    const r = await assess({ tool, input, ctx, title: this.task.title, agent: m.name }, this.deps.judge);
    if (this.stopped) return { behavior: "deny", message: this.stopped };
    const record = (behavior: typeof r.behavior, by: "rule" | "ai" | "you", reason: string) => this.update({
      permissions: [...(this.task.permissions ?? []), { id: store.newId(), at: Date.now(), agent: m.name, tool, what: what(tool, input), behavior, by, reason }].slice(-100),
    });
    if (r.behavior !== "ask") record(r.behavior, r.by, r.reason);
    if (r.behavior === "allow") return { behavior: "allow", updatedInput: input };
    if (r.behavior === "deny") {
      this.log({ role: m.id, kind: "output", text: `stili ปฏิเสธ: ${r.reason}` });
      return { behavior: "deny", message: `stili ปฏิเสธ: ${r.reason}` };
    }
    const reply = await this.askUser(m, tool, input, r.reason);
    if (!this.stopped) record(reply.behavior, "you", r.reason);
    return reply;
  }

  private askUser(m: Member, tool: string, input: any, note?: string): Promise<ToolReply> {
    if (store.config().unattended) return Promise.resolve({ behavior: "deny", message: NOBODY });
    return new Promise((resolve) => {
      const id = `${this.task.id}-${++this.seq}`;
      this.pending.set(id, { id, taskId: this.task.id, role: m.id, tool, input, note, resolve });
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
    for (const p of this.checking) p.kill();
    for (const p of this.questions) this.answer(p.id, { allow: false, message: reason });
    for (const a of this.agents.values()) a.kill();
  }

  protected async turn(id: string, text: string): Promise<string> {
    if (this.stopped) throw new Error(this.stopped);
    const reply = await this.agent(id).ask(text);
    this.replied = true;
    return reply;
  }

  protected update(patch: Partial<store.Task>) {
    // ปิด server แล้ว server ตัวใหม่เป็นเจ้าของไฟล์งาน
    if (this.stopped === SHUTDOWN) return;
    Object.assign(this.task, store.updateTask(this.task.id, patch));
    this.deps.emit("state", {});
  }

  protected note(text: string) {
    this.log({ role: this.lead.id, kind: "text", text });
  }

  protected finish(status: store.Status, patch: Partial<store.Task> = {}) {
    // ส่งงานแล้ว ถือว่าแก้ PR ให้เข้ากับ branch หลักเสร็จ
    this.update({ status, ...patch, ...(status === "pr" || status === "done" ? { syncing: false } : {}) });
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

  protected async idle() {
    // ข้อความที่ผู้ใช้สั่งลูกทีมตรง ๆ อาจยังทำอยู่
    while (!this.stopped && [...this.agents.values()].some((a) => a.busy)) await Bun.sleep(100);
    if (this.stopped) throw new Error(this.stopped);
  }

  /** รันคำสั่งตรวจเอง ไม่เชื่อรายงานของ agent */
  protected async runCheck(command: string, dir = this.ws!.dir): Promise<{ ok: boolean; output: string }> {
    this.verifying = { command, since: Date.now() };
    const result = await runShell(command, dir, `${this.task.id}-${++this.seq}`, this.checking).finally(() => (this.verifying = undefined));
    if (this.stopped) throw new Error(this.stopped);
    return result;
  }

  /** คืนข้อความบอกว่าไม่ผ่านเพราะอะไร หรือ null ถ้าผ่าน */
  private async verify(summary: string): Promise<string | null> {
    await this.idle();
    const allowAll = this.task.team.allowAll !== false;
    for (const command of this.task.plan?.checks ?? []) {
      const why = allowAll ? blockedCommand(command, { root: this.ws!.dir, place: this.task.place }) : safeCommand(command, this.task.place) ? null : "ไม่ใช่คำสั่งเทสต์หรือ build";
      if (why) { this.note(`ข้ามคำสั่งตรวจ ${command}: ${why}`); continue; }
      const r = await this.runCheck(command);
      this.note(`ตรวจ: ${command} → ${r.ok ? "ผ่าน" : "ไม่ผ่าน"}`);
      if (!r.ok) return `คำสั่งตรวจ \`${command}\` ไม่ผ่าน:\n${r.output}`;
    }
    for (const m of this.members.filter((x) => x.reviewer && !x.lead)) {
      const verdict = parseReview(await this.turn(m.id, review(this.task, summary)))
        ?? parseReview(await this.turn(m.id, 'จบคำตอบด้วยบล็อก ```json {"pass":true|false,"reason":"..."}'));
      this.note(`${m.name}: ${verdict?.pass ? "ผ่าน" : "ไม่ผ่าน"}`);
      if (!verdict?.pass) return `${m.name} ไม่ให้ผ่าน: ${verdict?.reason || "ไม่ได้ให้ผลตรวจ"}`;
    }
    return null;
  }

  /** ปิดงานที่ผ่านแล้ว: เปิด PR (หรือเข้า PR รวม) เสมอ ส่วนโฟลเดอร์จริงปล่อยไว้ให้ผู้ใช้ */
  private async deliver(title: string, summary: string, byLead = true) {
    await this.idle();
    if (this.task.place === "folder") return this.finish("done");
    if (!this.task.prUrl) {
      // คุยกับลูกทีมตรง ๆ หัวหน้ายังไม่ได้ตรวจ จึงไม่เปิด PR ใหม่
      if (byLead && store.batching(this.project)) {
        const patch = await settleCard(this.project, this.task, this.ws!, title, summary);
        return this.finish(patch.status!, patch);
      }
      if (!(await git.commit(this.ws!, title, summary))) {
        this.note("ไม่มีไฟล์ที่เปลี่ยน");
        return this.finish("done", { reason: "ไม่มีไฟล์ที่เปลี่ยน จึงไม่มี PR" });
      }
      if (!byLead) return this.finish("done");
      if (!(await git.hasRemote(this.ws!.dir))) {
        this.note("โปรเจกต์ไม่มี remote จึงไม่เปิด PR");
        return this.finish("done", { reason: `โปรเจกต์ไม่มี remote งานอยู่ใน ${this.ws!.branch}` });
      }
    }
    const url = await this.deps.openPr(this.ws!, this.task, title, `${summary}${decisions(this.task)}`);
    this.finish("pr", { prUrl: url });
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
        if (this.stopped || e instanceof RateLimited) throw e;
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
    const { maxRounds, verify } = this.task.team;
    const maxSteps = maxRounds * 3 + 4;
    let next = first;
    let badReplies = 0;
    let askedPlan = false;
    for (let step = 0; step < maxSteps; step++) {
      const reply = await this.turn(this.lead.id, next);
      this.canAsk = false;
      const v = parseVerdict(reply);
      // ทีมที่ผู้ใช้จัดเองไม่มี wait
      if (!v || v.action === "wait") {
        if (++badReplies > 1) return this.finish("escalated", { reason: `${this.lead.name} ตอบผิดรูปแบบ` });
        next = "อ่านคำสั่งไม่ได้ จบคำตอบด้วยบล็อก ```json ตามรูปแบบที่กำหนด";
        continue;
      }
      if (v.action === "escalate") return this.finish("escalated", { reason: v.reason });
      if (v.action === "plan") {
        this.update({ plan: { stories: v.stories, checks: v.checks } });
        next = "รับแผนแล้ว ทำต่อได้เลย ไม่ต้องรออนุมัติ";
        continue;
      }
      if (verify && !this.task.plan && !askedPlan && this.edited === false) {
        askedPlan = true;
        next = "ส่ง plan พร้อมเกณฑ์ผ่านและ checks ก่อน";
        continue;
      }
      if (v.action === "done") {
        const failed = verify && this.edited ? await this.verify(v.summary) : null;
        if (!failed) return this.deliver(v.title, v.summary);
        this.lastFailure = failed;
        if (++this.failures >= maxRounds) return this.finish("escalated", { reason: `ตรวจไม่ผ่าน ${maxRounds} ครั้ง\n${failed.slice(0, 500)}` });
        next = `${failed}\n\nแก้ให้ผ่าน`;
        continue;
      }
      // นับรอบเฉพาะตอนมีคนแก้ไฟล์ การปรึกษาอย่างเดียวไม่นับ
      const edits = v.tasks.some((t) => this.member(t.to)?.canEdit);
      if (edits) {
        this.edited = true;
        if (this.task.round >= maxRounds)
          return this.finish("escalated", { reason: `ทำครบ ${maxRounds} รอบแล้วยังไม่ผ่าน${this.lastFailure ? `\n${this.lastFailure.slice(0, 500)}` : ""}` });
        this.update({ round: this.task.round + 1 });
      }
      next = `${await this.dispatch(v)}\n\nตรวจผลด้วยตัวเอง`;
    }
    this.finish("escalated", { reason: `เกิน ${maxSteps} ขั้นโดยยังไม่จบ` });
  }

  protected async work({ target, first, solo }: Work): Promise<void> {
    if (solo || !target.lead) {
      const reply = await this.turn(target.id, first);
      await this.deliver(this.task.title, reply.slice(0, 2000), target.lead);
    } else await this.teamLoop(first);
  }

  async start(tickMs = 1000): Promise<void> {
    const { maxMinutes } = this.task.team;
    // เวลาที่รอคนตอบหรือรอคำสั่งต่อไม่นับรวมเพดาน
    const timer = setInterval(() => {
      if (this.pending.size === 0 && ![...this.agents.values()].some((a) => a.paused)) this.activeMs += tickMs;
      if (this.activeMs >= maxMinutes * 60_000) this.stop(`เกินเพดาน ${maxMinutes} นาที`);
    }, tickMs);
    const followup = this.task.followup;
    const wait = this.task.wait;
    const resumed = !!followup?.resume && !wait;
    let target = this.lead;
    let said = followup?.text;
    try {
      this.update({ status: "running", reason: undefined, followup: undefined, waitUntil: undefined, round: resumed ? this.task.round : 0 });
      this.ws = await this.deps.prepare(this.project, this.task);
      this.update({ ws: this.ws });

      let own = said;
      if (wait) {
        const r = await rejoin(this.project, { wait, waited: this.task.waited, followup }, this.ws);
        // ถูกหยุดระหว่างรวม คง wait ไว้ให้รอบหน้ารวมใหม่
        if (this.stopped) throw new Error(this.stopped);
        own = ownText({ wait, followup });
        said = r.text;
        this.ws = r.ws;
        this.update({ ws: r.ws, wait: undefined });
        this.note(r.text);
      }

      const solo = this.members.length === 1;
      target = this.member(followup?.member ?? "") ?? this.lead;
      if (own && !resumed) this.log({ role: target.id, kind: "user", text: own });
      // คุยต่อโดยไม่มี session เดิม ต้องเล่างานให้ฟังใหม่
      let first = !said ? intro(this.task, store.memory(this.project))
        : this.task.sessions[target.id] ? said
        : `${intro(this.task, store.memory(this.project))}\n\n# ข้อความจากผู้ใช้\n${said}`;
      this.canAsk = !said && !!this.task.interview && !store.config().unattended;
      if (this.canAsk) first = `${first}\n\n${INTERVIEW}`;
      // งานที่พักกลางทางอาจแก้ไฟล์ไปแล้ว ต้องตรวจก่อนจบ
      this.edited = resumed || target.canEdit;
      if (!resumed && !said) this.update({ plan: undefined });

      await this.work({ target, first, said, resumed, solo });
    } catch (e) {
      // ปิด server: คงสถานะกำลังทำไว้ server ตัวใหม่จะทำต่อ (ทีม AI) หรือบอกว่าถูกปิด
      if (this.stopped === SHUTDOWN) return;
      if (e instanceof RateLimited && e.until && !this.stopped) {
        const until = e.until + 60_000;
        // ข้อความของผู้ใช้ที่ยังไม่ถึง agent ต้องส่งใหม่ ไม่ใช่ทิ้ง
        const keep = wait && said && !this.task.wait && !this.replied ? { member: target.id, text: said }
          : followup && !resumed && !this.task.sessions[target.id] ? followup : { member: target.id, text: CONTINUE, resume: true };
        this.note(`ติด limit จะทำต่อเองเวลา ${new Date(until).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" })}`);
        this.update({ status: "queued", waitUntil: until, followup: keep });
      } else {
        const byUser = this.stopped === "ผู้ใช้สั่งหยุด";
        this.finish(byUser ? "stopped" : "escalated", { reason: this.stopped ?? (e as Error).message });
      }
    } finally {
      clearInterval(timer);
      for (const a of this.agents.values()) a.kill();
      this.pending.clear();
    }
  }
}

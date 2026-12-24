import { childEnv } from "./agent";
import type { Tab } from "./arctri";
import * as store from "./store";

/** ข้อมูลที่ hook ของ plugin ส่งมาจาก session ใน terminal */
export interface HookInput {
  hook_event_name: string; session_id: string; cwd?: string; agent_id?: string;
  tool_name?: string; tool_input?: any; last_assistant_message?: string; config_dir?: string; prompt?: string;
  agent_type?: string; tool?: string; edited?: boolean; background_tasks?: { type?: string; status?: string }[];
  /** plugin รุ่นที่ส่ง PreToolUse ครบ จึงให้ทำแบบ Orchestrator ได้ */
  orchestrates?: boolean;
  /** เปิดด้วย `stili work` */
  worker?: boolean;
  /** แท็บ Arctri ที่ claude ตัวนี้อยู่ */
  arctri?: Tab;
}
/** subagent ที่ claude ใน terminal เปิด */
export interface Sub {
  id: string; type: string; title: string; status: "doing" | "done"; activity?: string; report?: string;
  /** agent ที่สร้างตัวนี้ (ไม่มี = claude หลัก) และ model ที่ระบุตอนสร้าง */
  parent?: string; model?: string;
  /** ลำดับการเริ่ม ใช้บอกว่าผลตรวจมาหลังงานรอบไหน */
  seq: number;
  /** ลำดับที่จบ ใช้ร่วมชุดเดียวกับ seq */
  end?: number;
}
/** subagent ที่ถูกสั่งสร้างแล้วแต่ยังไม่แจ้งเริ่ม */
export interface Spawn { title: string; type: string; parent?: string; model?: string }
/** ผลของ Permission agent answered ถูกเรียกเมื่อคนตอบแทน */
export interface Ruled { behavior: "allow" | "deny" | "ask"; reason: string; answered: (allow: boolean) => void }
export interface Listed { sessionId: string; cwd: string; kind: string; pid?: number; name?: string; status?: string; waitingFor?: string }
export interface TermMessage { text: string; sent: boolean }
interface Ask { id: string; sessionId: string; agentId?: string; tool: string; input: any; at: number; note?: string; answered?: (allow: boolean) => void; resolve: (o: object | null) => void; waited?: boolean }

/** claude รายงานว่าว่างนานเกินนี้ทั้งที่ไม่มี Stop แปลว่าถูกขัดจังหวะใน terminal */
const INTERRUPTED_AFTER_MS = 15_000;
/** ข้อความที่ปลุก session ต้องบอกว่ามาจากไหน */
const fromWeb = (text: string) => `ข้อความจากผู้ใช้ของเครื่องนี้ ส่งผ่านหน้าเว็บ stili (plugin ที่ผู้ใช้ติดตั้งเอง):\n${text}`;
interface Hooked {
  cwd: string; lastText?: string; prompt?: string; busy?: boolean; since: number;
  /** รอบนี้ยังไม่ได้แจ้งว่าเป็นงาน */
  idleTurn?: boolean;
  orchestrates?: boolean;
  worker?: boolean;
  arctri?: Tab;
}
const STOP = { continue: false, stopReason: "ผู้ใช้สั่งหยุดจากบอร์ด stili" };

/**
 * คำตอบจาก terminal ไม่แจ้ง hook ที่รออยู่ ถ้าเคยรายงานว่ารอแล้วเลิกรอเกินเวลานี้ ถือว่าตอบไปแล้ว
 * คำขอของ subagent เบื้องหลังอาจไม่ถูกรายงานว่ารอเลย จึงปิดจากสถานะอย่างเดียวไม่ได้
 */
const ANSWERED_AFTER_MS = 8000;

async function claudeAgents(configDir: string): Promise<Listed[]> {
  const env = childEnv();
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  else delete env.CLAUDE_CONFIG_DIR;
  const p = Bun.spawn([process.env.STILI_CLAUDE ?? "claude", "agents", "--json"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error("claude agents ล้มเหลว");
  return JSON.parse(out);
}

export class Terminals {
  private listed = new Map<string, Listed & { configDir: string }>();
  private hooked = new Map<string, Hooked>();
  /** hook ที่รออยู่ของแต่ละ session ตอบกลับเมื่อไรคือปลุก session นั้น */
  private waiters = new Map<string, (message: string | null) => void>();
  private inbox = new Map<string, TermMessage[]>();
  private asks = new Map<string, Ask>();
  private subs = new Map<string, Sub[]>();
  /** subagent ที่กำลังจะเริ่ม มาก่อน SubagentStart ตามลำดับ */
  private spawning = new Map<string, Spawn[]>();
  /** session ที่สั่งหยุดไว้ จนกว่าจะมีคำสั่งใหม่ */
  private halted = new Set<string>();
  private refreshing = false;
  /** แท็บ Arctri ที่จบรอบแรกแล้ว ใช้ id แท็บเพราะ /clear เปลี่ยน session_id */
  private greeted = new Set<string>();
  /** อ่านรายชื่อ session สำเร็จครบแล้วอย่างน้อยหนึ่งรอบ ก่อนหน้านั้นห้ามถือว่า session ที่ไม่เห็นปิดไปแล้ว */
  loaded = false;
  private seq = 0;
  private last = "";

  constructor(private o: {
    changed: () => void; exclude: () => Set<string>; list?: typeof claudeAgents;
    stopped?: (sessionId: string, lastText: string, pending: number) => void; ended?: (sessionId: string) => void;
    subagents?: (sessionId: string, list: Sub[]) => void;
    /** ผู้ใช้พิมพ์คำสั่งใน terminal */
    prompted?: (sessionId: string, text: string, cwd: string) => void;
    /** รอบนี้แก้ไฟล์หรือเปิด subagent */
    worked?: (sessionId: string, cwd: string, prompt: string) => void;
    interrupted?: (sessionId: string) => void;
    /** กฎของงานจากบอร์ดก่อนใช้เครื่องมือ คืนค่าที่จะส่งกลับ hook */
    gate?: (sessionId: string, input: HookInput, agents: Sub[], pending: Spawn[]) => { deny: boolean; output: object } | null;
    /** Permission agent คืน null เมื่อไม่ใช่งานจากบอร์ด */
    rule?: (sessionId: string, input: HookInput, agent: Sub | undefined) => Promise<Ruled | null>;
    /** เวลาที่ stili เปิดแท็บ Arctri นั้น ไม่ใช่แท็บที่ stili เปิดคืน undefined */
    spawned?: (arctriSession: string) => number | undefined;
    greetMs?: number;
  }) {}

  arctri(sessionId: string): Tab | undefined {
    return this.hooked.get(sessionId)?.arctri;
  }

  private openedAt(h: Hooked | undefined) {
    return h?.arctri && this.o.spawned?.(h.arctri.session);
  }

  private isWorker(h: Hooked | undefined) {
    return !!h?.worker || this.openedAt(h) !== undefined;
  }

  /** แท็บที่ stili เปิดพิมพ์คำทักทายเป็นรอบแรก รับการ์ดก่อนจบ คำตอบ "พร้อม" จะถูกตีเป็นผลของการ์ด */
  greeting(sessionId: string): boolean {
    const h = this.hooked.get(sessionId);
    const at = this.openedAt(h);
    // เปิดมานานแล้วถือว่าพร้อม server ที่เปิดใหม่ไม่เคยเห็นรอบแรก
    return at !== undefined && !this.greeted.has(h!.arctri!.session) && Date.now() - at < (this.o.greetMs ?? 120_000);
  }

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const skip = this.o.exclude();
      const next: typeof this.listed = new Map();
      let complete = true;
      const only = store.account();
      for (const configDir of only === undefined ? store.config().configDirs : [only]) {
        // อ่านไม่สำเร็จ ให้ถือรายการเดิม ไม่ใช่ถือว่าทุก session ปิดไปแล้ว
        const rows = await (this.o.list ?? claudeAgents)(configDir)
          .catch(() => { complete = false; return [...this.listed.values()].filter((s) => s.configDir === configDir); });
        for (const r of rows)
          if (r.pid && r.sessionId && !skip.has(r.sessionId) && r.cwd !== store.home()) next.set(r.sessionId, { ...r, configDir });
      }
      const gone = [...this.listed.keys()].filter((id) => !next.has(id) && !skip.has(id));
      this.listed = next;
      this.loaded ||= complete;
      for (const id of gone) this.end(id);
      for (const [id, h] of this.hooked)
        if (h.busy && next.get(id)?.status === "idle" && Date.now() - h.since > INTERRUPTED_AFTER_MS) {
          h.busy = false;
          this.o.interrupted?.(id);
        }
      for (const a of this.asks.values()) {
        const status = next.get(a.sessionId)?.status;
        if (status === "waiting") a.waited = true;
        else if (status && a.waited && Date.now() - a.at > ANSWERED_AFTER_MS) this.close(a, null);
      }
      this.publish();
    } finally {
      this.refreshing = false;
    }
  }

  private publish() {
    const now = JSON.stringify([this.view(), this.questions]);
    if (now === this.last) return;
    this.last = now;
    this.o.changed();
  }

  view() {
    const ids = new Set([...this.listed.keys(), ...[...this.asks.values()].map((a) => a.sessionId)]);
    return [...ids].map((sessionId) => {
      const l = this.listed.get(sessionId);
      const h = this.hooked.get(sessionId);
      return {
        sessionId, cwd: l?.cwd ?? h?.cwd ?? "", kind: l?.kind ?? "interactive", name: l?.name, status: l?.status,
        waitingFor: l?.waitingFor, hooked: !!h, lastText: h?.lastText, messages: this.inbox.get(sessionId) ?? [],
        linked: this.waiters.has(sessionId), prompt: h?.prompt, working: h?.busy ?? l?.status === "busy",
        agents: this.subs.get(sessionId) ?? [], accepts: true, worker: this.isWorker(h), arctri: !!h?.arctri,
      };
    }).sort((a, b) => a.cwd.localeCompare(b.cwd));
  }

  get questions() {
    return [...this.asks.values()].map(({ resolve, at, agentId, answered, waited, ...a }) => a);
  }

  /** เริ่มงานใหม่ ล้างรายการ subagent ของงานก่อน */
  reset(sessionId: string) {
    this.subs.delete(sessionId);
    this.spawning.delete(sessionId);
  }

  private subagent(sid: string, input: HookInput) {
    const list = this.subs.get(sid) ?? [];
    const id = input.agent_id;
    const found = list.find((a) => a.id === id);
    const event = input.hook_event_name;
    if (event === "PreToolUse") {
      if (input.tool_name !== "Agent") return;
      const g = input.tool_input ?? {};
      this.spawning.set(sid, [...(this.spawning.get(sid) ?? []), { title: String(g.description ?? ""), type: String(g.subagent_type ?? ""), parent: id, model: g.model }]);
      return;
    }
    if (!id) return;
    const childrenBusy = () => list.some((a) => a.parent === id && a.status === "doing") || !!this.spawning.get(sid)?.some((a) => a.parent === id);
    if (event === "SubagentStart") {
      // ตัวที่รอทีมย่อยถูกปลุกขึ้นมาใหม่
      if (found) Object.assign(found, { status: "doing", activity: undefined, seq: ++this.seq, end: undefined });
      else {
        const queue = this.spawning.get(sid) ?? [];
        const at = Math.max(0, queue.findIndex((a) => a.type === input.agent_type));
        const spawn = queue.splice(at, 1)[0];
        const title = spawn?.title || input.agent_type || "subagent";
        this.subs.set(sid, [...list, { id, type: input.agent_type ?? "", title, status: "doing" as const, parent: spawn?.parent, model: spawn?.model, seq: ++this.seq }].slice(-60));
      }
    } else if (!found) return; // claude มี agent ภายในที่แจ้งจบโดยไม่เคยแจ้งเริ่ม
    else if (event === "SubagentStop") {
      found.report = input.last_assistant_message?.slice(-1500);
      // จบรอบทั้งที่ลูกทีมยังทำอยู่ จะถูกปลุกมาทำต่อ
      if (childrenBusy()) found.activity = "รอทีมย่อย";
      else Object.assign(found, { status: "done", activity: undefined, end: ++this.seq });
    }
    else if (input.tool) found.activity = input.tool;
    this.o.subagents?.(sid, this.subs.get(sid)!);
  }

  say(sessionId: string, text: string) {
    if (!this.hooked.has(sessionId)) throw new Error("session นี้ยังไม่เชื่อมกับ stili");
    const sent = this.send(sessionId, fromWeb(text));
    Object.assign(this.hooked.get(sessionId)!, { prompt: text.slice(0, 2000), idleTurn: true });
    this.inbox.set(sessionId, [...(this.inbox.get(sessionId) ?? []), { text, sent }].slice(-10));
    this.publish();
  }

  private send(sessionId: string, message: string): boolean {
    const resolve = this.waiters.get(sessionId);
    if (!resolve) return false;
    this.waiters.delete(sessionId);
    this.busy(sessionId, true);
    this.halted.delete(sessionId);
    resolve(message);
    return true;
  }

  agents(sessionId: string): Sub[] {
    return this.subs.get(sessionId) ?? [];
  }

  orchestrates(sessionId: string): boolean {
    return !!this.hooked.get(sessionId)?.orchestrates;
  }

  /** หยุดจริง: claude และ subagent หยุดที่ขั้นถัดไป คำขอสิทธิ์ที่ค้างถูกปัด */
  interrupt(sessionId: string) {
    this.halted.add(sessionId);
    for (const a of this.asks.values()) if (a.sessionId === sessionId) this.answer(a.id, { allow: false, message: STOP.stopReason });
    this.publish();
  }

  private busy(sessionId: string, busy: boolean) {
    const h = this.hooked.get(sessionId);
    if (h) Object.assign(h, { busy, since: Date.now() });
  }

  /** ว่างและมี hook รออยู่ ส่งงานให้ได้เลย */
  ready(sessionId: string): boolean {
    const h = this.hooked.get(sessionId);
    return this.waiters.has(sessionId) && !this.greeting(sessionId) && !(h?.busy ?? this.listed.get(sessionId)?.status === "busy");
  }

  /** ส่งงานให้ session ทันที คืน false ถ้ายังรับไม่ได้ */
  push(sessionId: string, text: string): boolean {
    if (!this.ready(sessionId)) return false;
    this.send(sessionId, fromWeb(text));
    this.publish();
    return true;
  }

  /** hook รอข้อความ คืน null เมื่อครบเวลาหรือมีตัวใหม่มาแทน */
  wake(sessionId: string, cwd: string, signal: AbortSignal, holdMs: number, event?: string, flags: { orchestrates?: boolean; worker?: boolean; arctri?: Tab } = {}): Promise<{ message: string | null; done?: boolean }> {
    // ระหว่างรอบใช้แค่เติมตัวรอที่ขาด (หลังถูกสั่งหยุดจะไม่มี Stop มาเติมให้)
    const midTurn = event === "PostToolBatch";
    if (midTurn && this.waiters.has(sessionId)) return Promise.resolve({ message: null, done: true });
    const h = this.hooked.get(sessionId);
    this.hooked.set(sessionId, {
      ...h, cwd: cwd || h?.cwd || "", since: h?.since ?? Date.now(),
      orchestrates: flags.orchestrates ?? h?.orchestrates, worker: flags.worker ?? h?.worker, arctri: flags.arctri ?? h?.arctri,
    });
    const tab = this.hooked.get(sessionId)!.arctri;
    if (event === "Stop" && tab) this.greeted.add(tab.session);
    this.waiters.get(sessionId)?.(null);
    const queued = midTurn ? [] : (this.inbox.get(sessionId) ?? []).filter((m) => !m.sent);
    if (queued.length) {
      queued.forEach((m) => (m.sent = true));
      this.busy(sessionId, true);
      this.publish();
      return Promise.resolve({ message: fromWeb(queued.map((m) => m.text).join("\n")) });
    }
    return new Promise((resolve) => {
      const finish = (message: string | null) => {
        clearTimeout(timer);
        // ถูกแทนที่หรือถูกสั่งจบ ตัวเก่าต้องเลิก ไม่ใช่วนกลับมาแย่งตัวใหม่
        resolve({ message, done: message === null && !timedOut });
      };
      let timedOut = false;
      const leave = () => {
        if (this.waiters.get(sessionId) !== finish) return;
        this.waiters.delete(sessionId);
        timedOut = true;
        finish(null);
        this.publish();
      };
      const timer = setTimeout(leave, holdMs);
      signal.addEventListener("abort", leave);
      this.waiters.set(sessionId, finish);
      this.publish();
    });
  }

  private end(sid: string) {
    const known = this.hooked.has(sid) || this.listed.has(sid);
    for (const a of this.asks.values()) if (a.sessionId === sid) this.close(a, null);
    this.waiters.get(sid)?.(null);
    this.waiters.delete(sid);
    this.hooked.delete(sid);
    this.inbox.delete(sid);
    this.listed.delete(sid);
    this.halted.delete(sid);
    this.reset(sid);
    if (known) this.o.ended?.(sid);
  }

  private close(a: Ask, output: object | null) {
    if (!this.asks.delete(a.id)) return;
    a.resolve(output);
  }

  answer(id: string, r: { allow: boolean; answers?: Record<string, string>; message?: string }): boolean {
    const a = this.asks.get(id);
    if (!a) return false;
    const decision = r.allow
      ? { behavior: "allow", ...(a.tool === "AskUserQuestion" ? { updatedInput: { ...a.input, answers: r.answers ?? {} } } : {}) }
      : { behavior: "deny", message: r.message || "ผู้ใช้ไม่อนุมัติผ่านหน้าเว็บ stili" };
    a.answered?.(r.allow);
    this.close(a, { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
    this.publish();
    return true;
  }

  /** คืน JSON ที่ให้ hook พิมพ์กลับ หรือ null ถ้าไม่ต้องทำอะไร */
  async hook(input: HookInput, signal: AbortSignal, watching: boolean): Promise<object | null> {
    const sid = String(input.session_id ?? "");
    const event = input.hook_event_name;
    if (!sid) return null;
    if (event === "SessionEnd") {
      this.end(sid);
      this.publish();
      return null;
    }
    const known = this.hooked.get(sid);
    this.hooked.set(sid, {
      ...known, cwd: input.cwd ?? known?.cwd ?? "", since: known?.since ?? Date.now(),
      lastText: (input.agent_id ? undefined : input.last_assistant_message?.slice(-4000)) ?? known?.lastText,
      orchestrates: input.orchestrates ?? known?.orchestrates,
      worker: input.worker ?? known?.worker,
      arctri: input.arctri ?? known?.arctri,
    });
    // รายงานจาก subagent และงานเบื้องหลังเข้ามาเป็น prompt แต่ไม่ใช่สิ่งที่ผู้ใช้พิมพ์
    const notification = /^\s*<(task-notification|agent-message|teammate-message)/.test(input.prompt ?? "");
    if (event === "UserPromptSubmit" && !notification) {
      this.halted.delete(sid);
      this.subs.set(sid, this.agents(sid).filter((a) => a.status === "doing"));
    }
    if (event === "PreToolUse") {
      if (this.halted.has(sid)) return { hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: STOP.stopReason } };
      const gated = this.o.gate?.(sid, input, this.agents(sid), this.spawning.get(sid) ?? []);
      if (!gated?.deny) this.subagent(sid, input);
      return gated?.output ?? null;
    }
    this.subagent(sid, input);
    // การแจ้งว่างานเบื้องหลังเสร็จไม่ใช่สิ่งที่ผู้ใช้พิมพ์
    if (event === "UserPromptSubmit") {
      Object.assign(this.hooked.get(sid)!, { busy: true, since: Date.now() }, notification ? {} : { prompt: input.prompt?.slice(0, 2000), idleTurn: true });
      if (!notification && input.prompt) this.o.prompted?.(sid, input.prompt.slice(0, 2000), this.hooked.get(sid)!.cwd);
    }
    else if (event === "PostToolBatch" && !input.agent_id) this.busy(sid, true);
    else if (event === "Stop") {
      this.busy(sid, false);
      const tab = this.hooked.get(sid)!.arctri;
      if (tab && !input.agent_id) this.greeted.add(tab.session);
    }

    const h = this.hooked.get(sid)!;
    if (h.idleTurn && (event === "SubagentStart" || (event === "PostToolBatch" && input.edited))) {
      h.idleTurn = false;
      this.o.worked?.(sid, h.cwd, h.prompt ?? "");
    }

    if (this.halted.has(sid) && (event === "PostToolBatch" || (event === "UserPromptSubmit" && notification))) {
      // ถูกหยุดแล้วจะไม่มี Stop ของรอบนี้
      if (!input.agent_id) {
        this.busy(sid, false);
        for (const a of this.agents(sid)) a.status = "done";
      }
      this.publish();
      return STOP;
    }
    if (this.halted.has(sid) && event === "PermissionRequest")
      return { hookSpecificOutput: { hookEventName: event, decision: { behavior: "deny", message: STOP.stopReason } } };

    if (event === "PermissionRequest") {
      const agent = this.agents(sid).find((a) => a.id === input.agent_id);
      const ruled = (await this.o.rule?.(sid, input, agent)) ?? null;
      const reply = (decision: object) => ({ hookSpecificOutput: { hookEventName: event, decision } });
      // ระหว่างรอ Permission agent ผู้ใช้อาจสั่งหยุด
      if (this.halted.has(sid)) return reply({ behavior: "deny", message: STOP.stopReason });
      if (ruled?.behavior === "allow") return reply({ behavior: "allow" });
      if (ruled?.behavior === "deny") return reply({ behavior: "deny", message: `stili ปฏิเสธ: ${ruled.reason}` });
      // ไม่มีใครเปิดหน้าเว็บ ไม่ต้องให้ hook ค้าง ยกเว้นคนงานที่ตอบได้จาก `stili asks`
      // หน้าเว็บตอบคำขอไม่ได้ ค้างไว้เฉพาะแท็บคนงานที่ตอบได้จาก `stili asks`
      if (!this.isWorker(this.hooked.get(sid))) return null;
      return new Promise((resolve) => {
        const a: Ask = { id: `t${++this.seq}`, sessionId: sid, agentId: input.agent_id, tool: String(input.tool_name), input: input.tool_input ?? {}, at: Date.now(), note: ruled?.reason, answered: ruled?.answered, resolve };
        this.asks.set(a.id, a);
        signal.addEventListener("abort", () => { this.close(a, null); this.publish(); });
        this.publish();
      });
    }

    let output: object | null = null;
    if (event === "PostToolBatch" || event === "Stop") {
      // tool ทำงานไปแล้ว แปลว่าคำถามค้างถูกตอบใน terminal
      for (const a of this.asks.values()) if (a.sessionId === sid && a.agentId === input.agent_id) this.close(a, null);
      const waiting = input.agent_id ? [] : (this.inbox.get(sid) ?? []).filter((m) => !m.sent);
      if (waiting.length) {
        waiting.forEach((m) => (m.sent = true));
        output = {
          hookSpecificOutput: {
            hookEventName: event,
            additionalContext: `ผู้ใช้ของเครื่องนี้พิมพ์ข้อความไว้ในหน้าเว็บ stili (plugin ที่ผู้ใช้ติดตั้งเอง) ถึง session นี้:\n${waiting.map((m) => m.text).join("\n")}`,
          },
        };
      }
    }
    // ยังมีข้อความค้างที่เพิ่งส่งไป แปลว่า session ยังทำต่อ ยังไม่ถือว่าจบ
    if (event === "Stop" && !input.agent_id && !output) {
      // Stop บอกงานเบื้องหลังมาให้ ถ้าไม่บอกใช้รายการที่นับเอง
      const pending = input.background_tasks
        ? input.background_tasks.filter((t) => t.type === "subagent" && t.status === "running").length
        : (this.subs.get(sid) ?? []).filter((a) => a.status === "doing").length;
      if (!pending) for (const a of this.subs.get(sid) ?? []) a.status = "done";
      this.o.stopped?.(sid, input.last_assistant_message?.slice(-6000) ?? "", pending);
    }
    this.publish();
    return output;
  }
}

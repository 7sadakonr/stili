import { childEnv } from "./shell";
import * as store from "./store";

/** ข้อมูลที่ hook ของ plugin ส่งมาจาก session ใน terminal */
export interface HookInput {
  hook_event_name: string; session_id: string; cwd?: string; agent_id?: string;
  tool_name?: string; tool_input?: any; last_assistant_message?: string; config_dir?: string; prompt?: string;
  agent_type?: string; tool_response?: { agentId?: string }; tool?: string; edited?: boolean; background_tasks?: { type?: string; status?: string }[];
  /** plugin รุ่นที่ส่ง PreToolUse ครบ จึงให้ทำแบบ Orchestrator ได้ */
  orchestrates?: boolean;
}
/** subagent ที่ claude ใน terminal เปิด */
export interface Sub {
  id: string; type: string; title: string; status: "doing" | "done" | "stopped"; activity?: string; report?: string;
  /** เวลาที่เริ่มและเวลาที่เห็นความเคลื่อนไหวล่าสุด (ms) */
  startedAt: number; seenAt: number;
  /** เครื่องมือ 20 ครั้งล่าสุด */
  history?: string[];
  /** ส่งรายงานผ่าน SubagentHandback แล้ว ข้อความตอนจบไม่ใช่รายงาน */
  handedBack?: boolean;
  /** agent ที่สร้างตัวนี้ (ไม่มี = claude หลัก) และ model ที่ระบุตอนสร้าง */
  parent?: string; model?: string;
  /** ลำดับการเริ่ม ใช้บอกว่าผลตรวจมาหลังงานรอบไหน */
  seq: number;
  /** ลำดับที่จบ ใช้ร่วมชุดเดียวกับ seq */
  end?: number;
}
/** subagent ที่ถูกสั่งสร้างแล้วแต่ยังไม่แจ้งเริ่ม */
export interface Spawn { title: string; type: string; parent?: string; model?: string }
/** ผลของ Permission agent */
export interface Ruled { behavior: "allow" | "deny" | "ask"; reason: string }
export interface Listed { sessionId: string; cwd: string; kind: string; pid?: number; name?: string; status?: string; waitingFor?: string }
export interface TermMessage { text: string; sent: boolean }
/** claude รายงานว่าว่างนานเกินนี้ทั้งที่ไม่มี Stop แปลว่าถูกขัดจังหวะใน terminal */
const INTERRUPTED_AFTER_MS = 15_000;
/** ข้อความที่ปลุก session ต้องบอกว่ามาจากไหน */
const fromWeb = (text: string) => `ข้อความจากผู้ใช้ของเครื่องนี้ ส่งผ่านหน้าเว็บ stili (plugin ที่ผู้ใช้ติดตั้งเอง):\n${text}`;
interface Hooked {
  cwd: string; lastText?: string; prompt?: string; busy?: boolean; since: number;
  /** รอบนี้ยังไม่ได้แจ้งว่าเป็นงาน */
  idleTurn?: boolean;
  orchestrates?: boolean;
  /** รอบนี้ผู้ใช้พิมพ์เองใน terminal ไม่ใช่ข้อความจาก stili หรือรายงานจาก subagent */
  typed?: boolean;
  /** เครื่องมือล่าสุดของ claude หลัก */
  activity?: string;
  /** ลำดับล่าสุดที่ claude หลักได้รับอะไรใหม่ agent ที่จบหลังจากนี้ยังไม่ได้ส่งรายงานถึง */
  seen?: number;
}
const STOP = { continue: false, stopReason: "ผู้ใช้สั่งหยุดจากบอร์ด stili" };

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
  private subs = new Map<string, Sub[]>();
  /** subagent ที่กำลังจะเริ่ม มาก่อน SubagentStart ตามลำดับ */
  private spawning = new Map<string, Spawn[]>();
  /** session ที่สั่งหยุดไว้ จนกว่าจะมีคำสั่งใหม่ */
  private halted = new Set<string>();
  /** subagent ที่ผู้ใช้สั่งหยุดรายตัว และข้อความที่ฝากไว้ให้ตัวที่ยังทำอยู่ (คีย์ `session/agent`) */
  private stoppedAgents = new Set<string>();
  private notes = new Map<string, string[]>();
  /** ชื่องานของ agent จากผลการสั่งสร้าง (คีย์ `session/agent`) SubagentStart ไม่บอกชื่อมา */
  private launched = new Map<string, Spawn>();
  private refreshing = false;
  /** อ่านรายชื่อ session สำเร็จครบแล้วอย่างน้อยหนึ่งรอบ ก่อนหน้านั้นห้ามถือว่า session ที่ไม่เห็นปิดไปแล้ว */
  loaded = false;
  private seq = 0;
  private last = "";

  constructor(private o: {
    changed: () => void; exclude: () => Set<string>; list?: typeof claudeAgents;
    stopped?: (sessionId: string, lastText: string, pending: number, typed: boolean) => void; ended?: (sessionId: string) => void;
    subagents?: (sessionId: string, list: Sub[]) => void;
    /** agent จบก่อนได้อ่านข้อความที่ฝากไว้ */
    undelivered?: (sessionId: string, agent: Sub, text: string) => void;
    /** session นี้ถือการ์ดที่กำลังทำอยู่ */
    holding?: (sessionId: string) => boolean;
    /** ผู้ใช้พิมพ์คำสั่งใน terminal */
    prompted?: (sessionId: string, text: string, cwd: string) => void;
    /** รอบนี้แก้ไฟล์หรือเปิด subagent */
    worked?: (sessionId: string, cwd: string, prompt: string) => void;
    interrupted?: (sessionId: string) => void;
    /** กฎของงานจากบอร์ดก่อนใช้เครื่องมือ คืนค่าที่จะส่งกลับ hook */
    gate?: (sessionId: string, input: HookInput, agents: Sub[], pending: Spawn[]) => { deny: boolean; output: object } | null;
    /** Permission agent คืน null เมื่อไม่ใช่งานจากบอร์ด */
    rule?: (sessionId: string, input: HookInput, agent: Sub | undefined) => Promise<Ruled | null>;
  }) {}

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
      this.publish();
    } finally {
      this.refreshing = false;
    }
  }

  private publish() {
    const now = JSON.stringify(this.view());
    if (now === this.last) return;
    this.last = now;
    this.o.changed();
  }

  view() {
    return [...this.listed.keys()].map((sessionId) => {
      const l = this.listed.get(sessionId);
      const h = this.hooked.get(sessionId);
      return {
        sessionId, cwd: l?.cwd ?? h?.cwd ?? "", kind: l?.kind ?? "interactive", name: l?.name, status: l?.status,
        waitingFor: l?.waitingFor, hooked: !!h, lastText: h?.lastText, messages: this.inbox.get(sessionId) ?? [],
        linked: this.waiters.has(sessionId), prompt: h?.prompt, working: h?.busy ?? l?.status === "busy",
        agents: this.subs.get(sessionId) ?? [], since: h?.since, activity: h?.activity,
      };
    }).sort((a, b) => a.cwd.localeCompare(b.cwd));
  }

  /** เริ่มงานใหม่ ล้างรายการ subagent ของงานก่อน */
  reset(sessionId: string) {
    this.subs.delete(sessionId);
    this.spawning.delete(sessionId);
    for (const key of this.notes.keys()) if (key.startsWith(`${sessionId}/`)) this.notes.delete(key);
  }

  /** หยุด agent ตัวเดียวกับทีมย่อยของมัน มีผลที่ hook ถัดไปของแต่ละตัว */
  stopAgent(sessionId: string, id: string) {
    for (const a of this.agents(sessionId)) if ((a.id === id || a.parent === id) && a.status === "doing") {
      this.stoppedAgents.add(`${sessionId}/${a.id}`);
      this.notes.delete(`${sessionId}/${a.id}`);
    }
    this.drop(sessionId, id);
    this.o.subagents?.(sessionId, this.agents(sessionId));
    this.publish();
  }

  /** หยุดและลืม agent เหล่านี้กับทีมย่อย ผลเดิมไม่นับอีก */
  forget(sessionId: string, ids: string[]) {
    for (const id of ids) this.stopAgent(sessionId, id);
    this.subs.set(sessionId, this.agents(sessionId).filter((a) => !ids.includes(a.id) && !ids.includes(a.parent ?? "")));
    this.publish();
  }

  /** ฝากข้อความให้ agent ที่ยังทำอยู่ เข้า context ตอนมันใช้เครื่องมือรอบถัดไป */
  tell(sessionId: string, id: string, text: string) {
    const key = `${sessionId}/${id}`;
    this.notes.set(key, [...(this.notes.get(key) ?? []), text]);
  }

  private subagent(sid: string, input: HookInput) {
    const list = this.subs.get(sid) ?? [];
    const id = input.agent_id;
    const found = list.find((a) => a.id === id);
    const event = input.hook_event_name;
    const mine = () => this.subs.get(sid) ?? [];
    if (found) found.seenAt = Date.now();
    if (event === "PreToolUse") {
      // TaskStop ไม่มี SubagentStop ตามมา ต้องจดเองว่าตัวไหนถูกหยุด ไม่อย่างนั้นค้างเป็นกำลังทำ
      if (input.tool_name === "TaskStop") {
        this.drop(sid, String(input.tool_input?.task_id ?? ""));
        return this.o.subagents?.(sid, mine());
      }
      // agent เบื้องหลังส่งรายงานด้วย tool นี้ Orchestrator ได้รับก่อน SubagentStop จึงนับว่าจบตั้งแต่ตรงนี้
      if (input.tool_name === "SubagentHandback" && found) {
        found.handedBack = true;
        this.finish(sid, found, input.tool_input?.message);
        return this.o.subagents?.(sid, mine());
      }
      if (input.tool_name !== "Agent") return;
      const g = input.tool_input ?? {};
      this.spawning.set(sid, [...(this.spawning.get(sid) ?? []), { title: String(g.description ?? ""), type: String(g.subagent_type ?? ""), parent: id, model: g.model }]);
      return;
    }
    if (!id) return;
    if (event === "SubagentStart") {
      // ตัวที่รอทีมย่อยถูกปลุกขึ้นมาใหม่
      if (found) Object.assign(found, { status: "doing", activity: undefined, seq: ++this.seq, end: undefined, handedBack: false });
      else {
        const queue = this.spawning.get(sid) ?? [];
        const known = this.launched.get(`${sid}/${id}`);
        const at = Math.max(0, queue.findIndex((a) => a.type === input.agent_type && (!known || a.title === known.title)));
        const spawn = { ...queue.splice(at, 1)[0], ...known };
        const title = spawn?.title || input.agent_type || "subagent";
        this.subs.set(sid, [...list, { id, type: input.agent_type ?? "", title, status: "doing" as const, parent: spawn?.parent, model: spawn?.model, seq: ++this.seq, startedAt: Date.now(), seenAt: Date.now() }].slice(-60));
      }
    } else if (!found) return; // claude มี agent ภายในที่แจ้งจบโดยไม่เคยแจ้งเริ่ม
    else if (event === "SubagentStop") {
      if (!found.handedBack) this.finish(sid, found, input.last_assistant_message);
    }
    else if (input.tool) {
      found.activity = input.tool;
      found.history = [...(found.history ?? []), input.tool].slice(-20);
    }
    this.o.subagents?.(sid, this.subs.get(sid)!);
  }

  private finish(sid: string, a: Sub, report: string | undefined) {
    a.report = report?.slice(-1500);
    // จบรอบทั้งที่ลูกทีมยังทำอยู่ จะถูกปลุกมาทำต่อ
    if (this.agents(sid).some((c) => c.parent === a.id && c.status === "doing") || this.spawning.get(sid)?.some((c) => c.parent === a.id)) {
      a.activity = "รอทีมย่อย";
      return;
    }
    Object.assign(a, { status: "done", activity: undefined, end: ++this.seq, seenAt: Date.now() });
    const unread = this.notes.get(`${sid}/${a.id}`);
    if (unread) {
      this.notes.delete(`${sid}/${a.id}`);
      this.o.undelivered?.(sid, a, unread.join("\n"));
    }
  }

  /** สองตัวที่เริ่มพร้อมกันเดาจากลำดับไม่ได้ ผลการสั่งสร้างบอกว่ารหัสไหนคืองานไหน */
  private named(sid: string, input: HookInput) {
    const id = input.tool_response?.agentId;
    if (input.tool_name !== "Agent" || !id) return;
    const g = input.tool_input ?? {};
    const spawn: Spawn = { title: String(g.description ?? ""), type: String(g.subagent_type ?? ""), parent: input.agent_id, model: g.model };
    this.launched.set(`${sid}/${id}`, spawn);
    const found = this.agents(sid).find((a) => a.id === id);
    if (!found) return;
    Object.assign(found, { title: spawn.title || found.title, parent: spawn.parent, model: spawn.model });
    this.o.subagents?.(sid, this.agents(sid));
    this.publish();
  }

  /** agent ถูกหยุด ทีมย่อยของมันถือว่าหยุดด้วย */
  private drop(sid: string, id: string) {
    for (const a of this.subs.get(sid) ?? [])
      if ((a.id === id || a.parent === id) && a.status === "doing") Object.assign(a, { status: "stopped", activity: undefined, end: ++this.seq, seenAt: Date.now() });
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
    const h = this.hooked.get(sessionId);
    if (h) Object.assign(h, { typed: false, seen: this.seq });
    resolve(message);
    return true;
  }

  agents(sessionId: string): Sub[] {
    return this.subs.get(sessionId) ?? [];
  }

  orchestrates(sessionId: string): boolean {
    return !!this.hooked.get(sessionId)?.orchestrates;
  }

  /** หยุดจริง: claude และ subagent หยุดที่ขั้นถัดไป */
  interrupt(sessionId: string) {
    this.halted.add(sessionId);
    this.publish();
  }

  private busy(sessionId: string, busy: boolean) {
    const h = this.hooked.get(sessionId);
    if (h) Object.assign(h, { busy, since: Date.now() });
  }

  /** ว่างและมี hook รออยู่ ส่งงานให้ได้เลย */
  ready(sessionId: string): boolean {
    const h = this.hooked.get(sessionId);
    return this.waiters.has(sessionId) && !(h?.busy ?? this.listed.get(sessionId)?.status === "busy");
  }

  /** ว่างมานานเท่าไรแล้ว (ms) ใช้กันการ์ดแทรกตอนผู้ใช้กำลังคุย */
  idleFor(sessionId: string): number {
    return Date.now() - (this.hooked.get(sessionId)?.since ?? Date.now());
  }

  /** ส่งงานให้ session ทันที คืน false ถ้ายังรับไม่ได้ */
  push(sessionId: string, text: string): boolean {
    if (!this.ready(sessionId)) return false;
    this.send(sessionId, fromWeb(text));
    this.publish();
    return true;
  }

  /** hook รอข้อความ คืน null เมื่อครบเวลาหรือมีตัวใหม่มาแทน */
  wake(sessionId: string, cwd: string, signal: AbortSignal, holdMs: number, event?: string, flags: { orchestrates?: boolean } = {}): Promise<{ message: string | null; done?: boolean }> {
    // ระหว่างรอบใช้แค่เติมตัวรอที่ขาด (หลังถูกสั่งหยุดจะไม่มี Stop มาเติมให้)
    const midTurn = event === "PostToolBatch";
    if (midTurn && this.waiters.has(sessionId)) return Promise.resolve({ message: null, done: true });
    const h = this.hooked.get(sessionId);
    this.hooked.set(sessionId, {
      ...h, cwd: cwd || h?.cwd || "", since: h?.since ?? Date.now(),
      orchestrates: flags.orchestrates ?? h?.orchestrates,
    });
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
    this.waiters.get(sid)?.(null);
    this.waiters.delete(sid);
    this.hooked.delete(sid);
    this.inbox.delete(sid);
    this.listed.delete(sid);
    this.halted.delete(sid);
    this.reset(sid);
    for (const key of this.stoppedAgents) if (key.startsWith(`${sid}/`)) this.stoppedAgents.delete(key);
    for (const key of this.launched.keys()) if (key.startsWith(`${sid}/`)) this.launched.delete(key);
    if (known) this.o.ended?.(sid);
  }

  /** คืน JSON ที่ให้ hook พิมพ์กลับ หรือ null ถ้าไม่ต้องทำอะไร */
  async hook(input: HookInput): Promise<object | null> {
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
    });
    if (event === "PostToolUse") {
      this.named(sid, input);
      return null;
    }
    if (!input.agent_id && (event === "UserPromptSubmit" || event === "PostToolBatch")) this.hooked.get(sid)!.seen = this.seq;
    const key = `${sid}/${input.agent_id}`;
    // Orchestrator ปลุกตัวที่เคยหยุดขึ้นมาใหม่
    if (event === "SubagentStart") this.stoppedAgents.delete(key);
    else if (input.agent_id && this.stoppedAgents.has(key)) {
      if (event === "PreToolUse") return { hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: STOP.stopReason } };
      if (event === "PermissionRequest") return { hookSpecificOutput: { hookEventName: event, decision: { behavior: "deny", message: STOP.stopReason } } };
      return event === "PostToolBatch" ? STOP : null;
    }
    // รายงานจาก subagent และงานเบื้องหลังเข้ามาเป็น prompt แต่ไม่ใช่สิ่งที่ผู้ใช้พิมพ์
    const notification = /^\s*<(task-notification|agent-message|teammate-message)/.test(input.prompt ?? "");
    if (event === "UserPromptSubmit" && !notification) {
      this.halted.delete(sid);
      // มีการ์ดทำอยู่ รายการ agent คือหลักฐานว่าใครทำและตรวจแล้ว ห้ามล้าง
      if (!this.o.holding?.(sid)) this.subs.set(sid, this.agents(sid).filter((a) => a.status === "doing"));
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
      this.hooked.get(sid)!.typed = !notification;
      Object.assign(this.hooked.get(sid)!, { busy: true, since: Date.now() }, notification ? {} : { prompt: input.prompt?.slice(0, 2000), idleTurn: true });
      if (!notification && input.prompt) this.o.prompted?.(sid, input.prompt.slice(0, 2000), this.hooked.get(sid)!.cwd);
    }
    else if (event === "PostToolBatch" && !input.agent_id) {
      this.busy(sid, true);
      this.hooked.get(sid)!.activity = input.tool;
    }
    else if (event === "Stop") this.busy(sid, false);

    const h = this.hooked.get(sid)!;
    if (h.idleTurn && (event === "SubagentStart" || (event === "PostToolBatch" && input.edited))) {
      h.idleTurn = false;
      this.o.worked?.(sid, h.cwd, h.prompt ?? "");
    }

    if (this.halted.has(sid) && (event === "PostToolBatch" || (event === "UserPromptSubmit" && notification))) {
      // ถูกหยุดแล้วจะไม่มี Stop ของรอบนี้
      if (!input.agent_id) {
        this.busy(sid, false);
        for (const a of this.agents(sid)) if (a.status === "doing") a.status = "done";
      }
      this.publish();
      return STOP;
    }
    if (event === "PermissionRequest") {
      const reply = (decision: object) => ({ hookSpecificOutput: { hookEventName: event, decision } });
      if (this.halted.has(sid)) return reply({ behavior: "deny", message: STOP.stopReason });
      const agent = this.agents(sid).find((a) => a.id === input.agent_id);
      const ruled = (await this.o.rule?.(sid, input, agent)) ?? null;
      // ระหว่างรอ Permission agent ผู้ใช้อาจสั่งหยุด
      if (this.halted.has(sid)) return reply({ behavior: "deny", message: STOP.stopReason });
      if (ruled?.behavior === "allow") return reply({ behavior: "allow" });
      if (ruled?.behavior === "deny") return reply({ behavior: "deny", message: `stili ปฏิเสธ: ${ruled.reason}` });
      // ไม่ตัดสิน ให้ claude ถามใน terminal ตามปกติ
      return null;
    }

    let output: object | null = null;
    const note = event === "PostToolBatch" && input.agent_id ? this.notes.get(key) : undefined;
    if (note) {
      this.notes.delete(key);
      output = { hookSpecificOutput: { hookEventName: event, additionalContext: fromWeb(note.join("\n")) } };
    }
    if (event === "PostToolBatch" || event === "Stop") {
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
      let pending = input.background_tasks
        ? input.background_tasks.filter((t) => t.type === "subagent" && t.status === "running").length
        : (this.subs.get(sid) ?? []).filter((a) => a.status === "doing").length;
      // ตัวที่เพิ่งจบยังไม่ได้ส่งรายงานถึง claude จะตอบอีกรอบ คำตอบที่สรุปผลแล้วใช้ได้เลย
      if (!/```json/.test(input.last_assistant_message ?? ""))
        pending += this.agents(sid).filter((a) => !a.parent && a.status === "done" && (a.end ?? 0) > (h.seen ?? 0)).length;
      if (!pending) for (const a of this.subs.get(sid) ?? []) if (a.status === "doing") a.status = "done";
      this.o.stopped?.(sid, input.last_assistant_message?.slice(-6000) ?? "", pending, !!h.typed);
    }
    this.publish();
    return output;
  }
}

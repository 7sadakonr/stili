import { childEnv } from "./agent";
import * as store from "./store";

/** ข้อมูลที่ hook ของ plugin ส่งมาจาก session ใน terminal */
export interface HookInput {
  hook_event_name: string; session_id: string; cwd?: string; agent_id?: string;
  tool_name?: string; tool_input?: any; last_assistant_message?: string; config_dir?: string; prompt?: string;
  agent_type?: string; tool?: string; background_tasks?: { type?: string; status?: string }[];
}
/** subagent ที่ claude ใน terminal เปิด */
export interface Sub { id: string; type: string; title: string; status: "doing" | "done"; activity?: string; report?: string }
export interface Listed { sessionId: string; cwd: string; kind: string; pid?: number; name?: string; status?: string; waitingFor?: string }
export interface TermMessage { text: string; sent: boolean }
interface Ask { id: string; sessionId: string; agentId?: string; tool: string; input: any; at: number; resolve: (o: object | null) => void }

/** claude รายงานว่าว่างนานเกินนี้ทั้งที่ไม่มี Stop แปลว่าถูกขัดจังหวะใน terminal */
const INTERRUPTED_AFTER_MS = 15_000;
/** ข้อความที่ปลุก session ต้องบอกว่ามาจากไหน */
const fromWeb = (text: string) => `ข้อความจากผู้ใช้ของเครื่องนี้ ส่งผ่านหน้าเว็บ stili (plugin ที่ผู้ใช้ติดตั้งเอง):\n${text}`;
interface Hooked { cwd: string; lastText?: string; prompt?: string; busy?: boolean; since: number }

/** คำตอบจาก terminal ไม่แจ้ง hook ที่รออยู่ ถ้า claude ไม่ได้รออะไรแล้วเกินเวลานี้ ถือว่าตอบไปแล้ว */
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
  /** ชื่องานของ subagent ที่กำลังจะเริ่ม มาก่อน SubagentStart ตามลำดับ */
  private titles = new Map<string, string[]>();
  private refreshing = false;
  private seq = 0;
  private last = "";

  constructor(private o: {
    changed: () => void; exclude: () => Set<string>; list?: typeof claudeAgents;
    stopped?: (sessionId: string, lastText: string, pending: number) => void; ended?: (sessionId: string) => void;
    subagents?: (sessionId: string, list: Sub[]) => void;
  }) {}

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const skip = this.o.exclude();
      const next: typeof this.listed = new Map();
      for (const configDir of store.config().configDirs) {
        // อ่านไม่สำเร็จ ให้ถือรายการเดิม ไม่ใช่ถือว่าทุก session ปิดไปแล้ว
        const rows = await (this.o.list ?? claudeAgents)(configDir)
          .catch(() => [...this.listed.values()].filter((s) => s.configDir === configDir));
        for (const r of rows)
          if (r.pid && r.sessionId && !skip.has(r.sessionId) && r.cwd !== store.home()) next.set(r.sessionId, { ...r, configDir });
      }
      const gone = [...this.listed.keys()].filter((id) => !next.has(id) && !skip.has(id));
      this.listed = next;
      for (const id of gone) this.end(id);
      for (const [id, h] of this.hooked)
        if (h.busy && next.get(id)?.status === "idle" && Date.now() - h.since > INTERRUPTED_AFTER_MS) h.busy = false;
      for (const a of this.asks.values()) {
        const status = next.get(a.sessionId)?.status;
        if (status && status !== "waiting" && Date.now() - a.at > ANSWERED_AFTER_MS) this.close(a, null);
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
    const off = store.closedSessions();
    const ids = new Set([...this.listed.keys(), ...[...this.asks.values()].map((a) => a.sessionId)]);
    return [...ids].map((sessionId) => {
      const l = this.listed.get(sessionId);
      const h = this.hooked.get(sessionId);
      return {
        sessionId, cwd: l?.cwd ?? h?.cwd ?? "", kind: l?.kind ?? "interactive", name: l?.name, status: l?.status,
        waitingFor: l?.waitingFor, hooked: !!h, lastText: h?.lastText, messages: this.inbox.get(sessionId) ?? [],
        linked: this.waiters.has(sessionId), prompt: h?.prompt, working: h?.busy ?? l?.status === "busy",
        agents: this.subs.get(sessionId) ?? [], accepts: !off.includes(sessionId),
      };
    }).sort((a, b) => a.cwd.localeCompare(b.cwd));
  }

  get questions() {
    return [...this.asks.values()].map(({ resolve, at, agentId, ...a }) => a);
  }

  /** เริ่มงานใหม่ ล้างรายการ subagent ของงานก่อน */
  reset(sessionId: string) {
    this.subs.delete(sessionId);
    this.titles.delete(sessionId);
  }

  private subagent(sid: string, input: HookInput) {
    const list = this.subs.get(sid) ?? [];
    const id = input.agent_id;
    const found = list.find((a) => a.id === id);
    const event = input.hook_event_name;
    if (event === "PreToolUse") {
      if (input.tool_name === "Agent") this.titles.set(sid, [...(this.titles.get(sid) ?? []), String(input.tool_input?.description ?? "")]);
      return;
    }
    if (!id) return;
    if (event === "SubagentStart") {
      if (found) return;
      const title = this.titles.get(sid)?.shift() || input.agent_type || "subagent";
      this.subs.set(sid, [...list, { id, type: input.agent_type ?? "", title, status: "doing" as const }].slice(-30));
    } else if (!found) return; // claude มี agent ภายในที่แจ้งจบโดยไม่เคยแจ้งเริ่ม
    else if (event === "SubagentStop") Object.assign(found, { status: "done", activity: undefined, report: input.last_assistant_message?.slice(-1500) });
    else if (input.tool) found.activity = input.tool;
    this.o.subagents?.(sid, this.subs.get(sid)!);
  }

  say(sessionId: string, text: string) {
    if (!this.hooked.has(sessionId)) throw new Error("session นี้ยังไม่เชื่อมกับ stili");
    const sent = this.send(sessionId, fromWeb(text));
    this.inbox.set(sessionId, [...(this.inbox.get(sessionId) ?? []), { text, sent }].slice(-10));
    this.publish();
  }

  private send(sessionId: string, message: string): boolean {
    const resolve = this.waiters.get(sessionId);
    if (!resolve) return false;
    this.waiters.delete(sessionId);
    this.busy(sessionId, true);
    resolve(message);
    return true;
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

  /** ส่งงานให้ session ทันที คืน false ถ้ายังรับไม่ได้ */
  push(sessionId: string, text: string): boolean {
    if (!this.ready(sessionId)) return false;
    this.send(sessionId, fromWeb(text));
    this.publish();
    return true;
  }

  /** hook รอข้อความ คืน null เมื่อครบเวลาหรือมีตัวใหม่มาแทน */
  wake(sessionId: string, cwd: string, signal: AbortSignal, holdMs: number): Promise<{ message: string | null; done?: boolean }> {
    const h = this.hooked.get(sessionId);
    this.hooked.set(sessionId, { ...h, cwd: cwd || h?.cwd || "", since: h?.since ?? Date.now() });
    this.waiters.get(sessionId)?.(null);
    const queued = (this.inbox.get(sessionId) ?? []).filter((m) => !m.sent);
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
    });
    this.subagent(sid, input);
    // การแจ้งว่างานเบื้องหลังเสร็จไม่ใช่สิ่งที่ผู้ใช้พิมพ์
    if (event === "UserPromptSubmit") Object.assign(this.hooked.get(sid)!, { busy: true, since: Date.now() }, input.prompt?.startsWith("<task-notification") ? {} : { prompt: input.prompt?.slice(0, 500) });
    else if (event === "PostToolBatch" && !input.agent_id) this.busy(sid, true);
    else if (event === "Stop") this.busy(sid, false);

    if (event === "PermissionRequest") {
      // ไม่มีใครเปิดหน้าเว็บ ไม่ต้องให้ hook ค้าง
      if (!watching) return null;
      return new Promise((resolve) => {
        const a: Ask = { id: `t${++this.seq}`, sessionId: sid, agentId: input.agent_id, tool: String(input.tool_name), input: input.tool_input ?? {}, at: Date.now(), resolve };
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

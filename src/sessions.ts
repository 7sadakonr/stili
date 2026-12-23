import { childEnv } from "./agent";
import * as store from "./store";

/** ข้อมูลที่ hook ของ plugin ส่งมาจาก session ใน terminal */
export interface HookInput {
  hook_event_name: string; session_id: string; cwd?: string; agent_id?: string;
  tool_name?: string; tool_input?: any; last_assistant_message?: string; config_dir?: string;
}
export interface Listed { sessionId: string; cwd: string; kind: string; pid?: number; name?: string; status?: string; waitingFor?: string }
export interface TermMessage { text: string; sent: boolean }
interface Ask { id: string; sessionId: string; agentId?: string; tool: string; input: any; at: number; resolve: (o: object | null) => void }

/** คำตอบจาก terminal ไม่แจ้ง hook ที่รออยู่ ถ้า claude ไม่ได้รออะไรแล้วเกินเวลานี้ ถือว่าตอบไปแล้ว */
const ANSWERED_AFTER_MS = 8000;

async function claudeAgents(configDir: string): Promise<Listed[]> {
  const env = childEnv();
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  else delete env.CLAUDE_CONFIG_DIR;
  const p = Bun.spawn([process.env.STILI_CLAUDE ?? "claude", "agents", "--json"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  return JSON.parse(out);
}

export class Terminals {
  private listed = new Map<string, Listed & { configDir: string }>();
  private hooked = new Map<string, { cwd: string; lastText?: string }>();
  private inbox = new Map<string, TermMessage[]>();
  private asks = new Map<string, Ask>();
  private refreshing = false;
  private seq = 0;
  private last = "";

  constructor(private o: { changed: () => void; exclude: () => Set<string>; list?: typeof claudeAgents }) {}

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const skip = this.o.exclude();
      const next: typeof this.listed = new Map();
      for (const configDir of store.config().configDirs) {
        const rows = await (this.o.list ?? claudeAgents)(configDir).catch(() => [] as Listed[]);
        for (const r of rows)
          if (r.pid && r.sessionId && !skip.has(r.sessionId) && r.cwd !== store.home()) next.set(r.sessionId, { ...r, configDir });
      }
      this.listed = next;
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
    const ids = new Set([...this.listed.keys(), ...[...this.asks.values()].map((a) => a.sessionId)]);
    return [...ids].map((sessionId) => {
      const l = this.listed.get(sessionId);
      const h = this.hooked.get(sessionId);
      return {
        sessionId, cwd: l?.cwd ?? h?.cwd ?? "", kind: l?.kind ?? "interactive", name: l?.name, status: l?.status,
        waitingFor: l?.waitingFor, hooked: !!h, lastText: h?.lastText, messages: this.inbox.get(sessionId) ?? [],
      };
    }).sort((a, b) => a.cwd.localeCompare(b.cwd));
  }

  get questions() {
    return [...this.asks.values()].map(({ resolve, at, agentId, ...a }) => a);
  }

  say(sessionId: string, text: string) {
    if (!this.hooked.has(sessionId)) throw new Error("session นี้ยังไม่เชื่อมกับ stili");
    this.inbox.set(sessionId, [...(this.inbox.get(sessionId) ?? []), { text, sent: false }].slice(-10));
    this.publish();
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
      for (const a of this.asks.values()) if (a.sessionId === sid) this.close(a, null);
      this.hooked.delete(sid);
      this.inbox.delete(sid);
      this.listed.delete(sid);
      this.publish();
      return null;
    }
    const known = this.hooked.get(sid) ?? { cwd: "" };
    this.hooked.set(sid, { cwd: input.cwd ?? known.cwd, lastText: input.last_assistant_message?.slice(0, 300) ?? known.lastText });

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
    this.publish();
    return output;
  }
}

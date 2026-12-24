import { account, config } from "./store";

export interface ToolRequest { tool: string; input: any }
export type ToolReply = { behavior: "allow"; updatedInput: any } | { behavior: "deny"; message: string };
export interface AgentEvent { role: string; kind: "text" | "tool" | "output" | "user" | "state"; text: string }
export interface AgentOptions {
  role: string; cwd: string; model: string; compact: number; system: string;
  resume?: string;
  onSession?: (id: string) => void;
  onEvent: (e: AgentEvent) => void;
  onTool: (r: ToolRequest) => Promise<ToolReply>;
}
/** ติด limit ของบัญชี until เป็น null เมื่อรอไปก็ไม่หาย */
export class RateLimited extends Error {
  constructor(readonly until: number | null) { super("ติด limit การใช้งานของบัญชี claude"); }
}

export interface AgentLike {
  readonly busy: boolean;
  /** ถูกหยุดกลางรอบและรอข้อความถัดไป */
  readonly paused?: boolean;
  ask(text: string): Promise<string>;
  say(text: string): void;
  interrupt(): void;
  kill(): void;
}

// ตัดตัวแปรของ session แม่ออก แต่คง CLAUDE_CONFIG_DIR ไว้เพื่อใช้ login เดิม
// ถ้าตั้ง claudeConfigDir ใน config.json จะใช้บัญชีนั้นแทน
export function childEnv(): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k, v]) => v !== undefined && k !== "CLAUDECODE" && !k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_JOB_DIR"
        // agent เบื้องหลังต้องไม่สวมรอยเป็นแท็บ Arctri ที่เปิด server
        && !k.startsWith("ARCTRI_"),
    ),
  ) as Record<string, string>;
  env.STILI_AGENT = "1"; // hook ของ plugin stili จะไม่ทำงานซ้อนกับ agent ของ stili เอง
  const dir = account();
  // ชี้ ~/.claude ตรง ๆ ทำให้ claude หา login ไม่เจอ บัญชีธรรมดาจึงต้องไม่ตั้งตัวแปรนี้
  if (dir === "") delete env.CLAUDE_CONFIG_DIR;
  else if (dir) env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

export class ClaudeAgent implements AgentLike {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private waiter: { resolve: (s: string) => void; reject: (e: Error) => void } | null = null;
  private idle: (() => void)[] = [];
  private injected = false;
  private interrupted = false;
  private settle: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private dead = false;
  private session: string | undefined;
  private limit: { status?: string; resetsAt?: number; errorCode?: string } | null = null;
  busy = false;
  paused = false;

  constructor(private o: AgentOptions, private bin = process.env.STILI_CLAUDE ?? "claude") {}

  private start() {
    if (this.proc) return;
    const args = [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--permission-prompt-tool", "stdio", "--permission-mode", "manual",
      "--setting-sources", "project", "--strict-mcp-config",
      "--tools", "Bash,Read,Edit,Write,AskUserQuestion",
      "--model", this.o.model, "--autocompact", String(this.o.compact),
      "--append-system-prompt", this.o.system,
      // ไม่โหลด settings ของผู้ใช้ จึงต้องปิดลายเซ็นใน commit และ PR เอง
      "--settings", JSON.stringify({ attribution: { commit: "", pr: "" }, includeCoAuthoredBy: false }),
    ];
    const resume = this.session ?? this.o.resume;
    if (resume) args.push("--resume", resume);
    this.proc = Bun.spawn([this.bin, ...args], { cwd: this.o.cwd, env: childEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.send({ type: "control_request", request_id: "init", request: { subtype: "initialize" } });
    this.read(this.proc);
  }

  private send(msg: unknown) {
    const stdin = this.proc?.stdin as import("bun").FileSink | undefined;
    stdin?.write(JSON.stringify(msg) + "\n");
    stdin?.flush();
  }

  private event(kind: AgentEvent["kind"], text: string) {
    this.o.onEvent({ role: this.o.role, kind, text: text.slice(0, 4000) });
  }

  private setBusy(b: boolean) {
    if (this.busy === b) return;
    this.busy = b;
    this.event("state", b ? "busy" : "idle");
    if (!b) this.idle.splice(0).forEach((f) => f());
  }

  private async read(proc: ReturnType<typeof Bun.spawn>) {
    const stderr = new Response(proc.stderr as ReadableStream).text();
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try { this.handle(JSON.parse(line)); } catch (e) { this.event("output", `อ่านข้อความไม่ได้: ${e}`); }
      }
    }
    const code = await proc.exited;
    this.proc = null;
    this.paused = false;
    this.setBusy(false);
    this.waiter?.reject(new Error(this.dead ? "ถูกหยุด" : `claude ปิดตัว (exit ${code}) ${(await stderr).slice(-500)}`));
    this.waiter = null;
  }

  private handle(m: any) {
    if (typeof m.session_id === "string" && m.session_id !== this.session) {
      this.session = m.session_id;
      this.o.onSession?.(m.session_id);
    }
    if (m.type === "control_request" && m.request?.subtype === "can_use_tool") {
      const { tool_name, input } = m.request;
      // ตรวจสิทธิ์ล้มต้องไม่พา server ปิด ปฏิเสธคำขอนั้นแทน
      this.o.onTool({ tool: tool_name, input }).catch((e) => ({ behavior: "deny" as const, message: `ตรวจสิทธิ์ไม่สำเร็จ: ${(e as Error).message}` })).then((response) =>
        this.send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } }),
      );
      return;
    }
    if (m.type === "assistant" || m.type === "user") {
      if (this.settle) { clearTimeout(this.settle); this.settle = null; }
      if (m.type === "assistant") this.setBusy(true);
      const content = Array.isArray(m.message?.content) ? m.message.content : [];
      for (const c of content) {
        if (c.type === "text" && m.type === "assistant") this.event("text", c.text);
        if (c.type === "tool_use") this.event("tool", `${c.name}  ${c.input?.command ?? c.input?.file_path ?? ""}`);
        if (c.type === "tool_result") {
          const out = typeof c.content === "string" ? c.content : (c.content ?? []).map((x: any) => x.text ?? "").join("\n");
          this.event("output", out.slice(-1200));
        }
      }
    }
    if (m.type === "rate_limit_event") this.limit = m.rate_limit_info;
    if (m.type === "result") this.finish(m);
  }

  private finish(m: any) {
    // กดหยุดตอนที่ตอบจบพอดี ผลสำเร็จแล้วต้องใช้ ไม่ใช่ทิ้งแล้วค้างรอ
    if (this.interrupted && m.subtype === "success" && !m.is_error && String(m.result ?? "").trim()) this.interrupted = false;
    if (this.interrupted) { // ผู้ใช้สั่งหยุดรอบนี้ รอข้อความถัดไปแทนการส่งผลให้ loop
      this.interrupted = false;
      this.paused = !!this.waiter;
      this.setBusy(false);
      return;
    }
    const done = () => {
      this.settle = null;
      this.injected = false;
      const w = this.waiter;
      this.waiter = null;
      this.setBusy(false);
      if (!w) return;
      if (m.subtype === "success" && !m.is_error) w.resolve(String(m.result ?? ""));
      else if (this.limit?.status === "rejected") {
        const at = this.limit.errorCode === "credits_required" ? undefined : this.limit.resetsAt;
        w.reject(new RateLimited(at ? (at < 1e12 ? at * 1000 : at) : null));
      } else w.reject(new Error(`claude: ${m.result ?? m.subtype}`));
    };
    // ข้อความแทรกอาจกลายเป็นอีกรอบ รอให้เงียบก่อนค่อยปิดงาน
    if (this.injected) this.settle = setTimeout(done, 3000);
    else done();
  }

  private user(text: string) {
    this.paused = false;
    this.limit = null;
    this.start();
    this.setBusy(true);
    this.send({ type: "user", message: { role: "user", content: text } });
  }

  async ask(text: string): Promise<string> {
    while (this.busy) await new Promise<void>((r) => this.idle.push(r));
    if (this.dead) throw new Error("ถูกหยุด");
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.user(text);
    });
  }

  say(text: string) {
    if (this.busy) this.injected = true;
    this.event("user", text);
    this.user(text);
  }

  interrupt() {
    if (!this.busy) return;
    this.interrupted = true;
    this.send({ type: "control_request", request_id: `int${++this.seq}`, request: { subtype: "interrupt" } });
  }

  kill() {
    this.dead = true;
    this.waiter?.reject(new Error("ถูกหยุด"));
    this.waiter = null;
    this.proc?.kill();
  }
}

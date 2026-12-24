import { realpathSync } from "node:fs";

/** แท็บของ Arctri ที่สั่งงานแทนได้ token เก็บในหน่วยความจำเท่านั้น */
export interface Tab { session: string; url: string; token: string }

/** ค่าจาก HTTP เชื่อไม่ได้ รับเฉพาะรูปแบบของ Arctri บนเครื่องนี้ ไม่ให้ยิงออกไปที่อื่น */
export function valid(x: unknown): Tab | undefined {
  const { session, url, token } = (x ?? {}) as Record<string, unknown>;
  if (typeof session !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(session)) return;
  if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(url)) return;
  if (typeof token !== "string" || !/^[0-9a-f]{48}$/.test(token)) return;
  return { session, url, token };
}

export const fromEnv = (env: Record<string, string | undefined>) =>
  valid({ session: env.ARCTRI_SESSION, url: env.ARCTRI_MCP_URL, token: env.ARCTRI_MCP_TOKEN });

export async function call(tab: Tab, tool: string, args: Record<string, string>, timeoutMs = 10_000): Promise<string> {
  const res = await fetch(tab.url.replace(/\/mcp$/, `/cli/${tool}`), {
    method: "POST",
    headers: { authorization: `Bearer ${tab.token}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(args).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text.replaceAll(tab.token, "***") || `Arctri ตอบ ${res.status}`);
  return text;
}

const PROMPT = "นี่คือแท็บคนงานของบอร์ด stili การ์ดจะเข้ามาเอง ตอนนี้ยังไม่ต้องทำอะไร ตอบว่า พร้อม คำเดียว";

/** เปิดแท็บคนงานจากแท็บของโปรเจกต์นี้ คืน id (ARCTRI_SESSION) ของแท็บใหม่ */
export async function open(callers: Tab[], root: string): Promise<string> {
  const want = realpathSync(root);
  let last = new Error("ไม่มีแท็บ Arctri ให้สั่ง");
  for (const tab of callers) {
    let spawning = false;
    try {
      const { cwd } = JSON.parse(await call(tab, "whoami", {}));
      const dir = typeof cwd === "string" ? cwd : cwd?.path;
      if (!dir || realpathSync(dir) !== want) throw new Error(`แท็บอยู่คนละโฟลเดอร์กับ ${root}`);
      spawning = true;
      const { id } = JSON.parse(await call(tab, "agent_spawn", { prompt: PROMPT, agent: "claude-code" }, 30_000));
      if (typeof id !== "string" || !id) throw new Error("agent_spawn ไม่ได้บอก id ของแท็บใหม่");
      return id;
    } catch (e) {
      last = e as Error;
      // หมดเวลาตอนเปิด แท็บอาจขึ้นแล้ว สั่งแท็บอื่นต่อจะได้สองแท็บ
      if (spawning && last.name === "TimeoutError") break;
    }
  }
  throw last;
}

/** สถานะบนแท็บของ Arctri ส่งไม่ได้ก็ไม่ให้งานล้ม */
export async function report(tab: Tab, state: "working" | "blocked" | "done" | "idle", message: string): Promise<boolean> {
  try {
    await call(tab, "agent_report_status", { state, message: message.replace(/\s+/g, " ").trim().slice(0, 200) });
    return true;
  } catch { return false; }
}

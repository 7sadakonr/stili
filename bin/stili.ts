#!/usr/bin/env bun
import { existsSync, openSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fromEnv } from "../src/arctri";
import { diskWarning } from "../src/disk";
import * as store from "../src/store";
import * as tty from "../src/tty";

const serverFile = () => join(store.home(), "server.json");
type Info = { pid: number; port: number; token: string };

async function alive(): Promise<Info | null> {
  const info = store.readJson<Info | null>(serverFile(), null);
  if (!info) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${info.port}/api/state`, { headers: { authorization: `Bearer ${info.token}` }, signal: AbortSignal.timeout(2000) });
    return r.ok ? info : null;
  } catch { return null; }
}
const link = (i: Info) => `http://127.0.0.1:${i.port}/?token=${i.token}`;
const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

/** เปิด server เบื้องหลังถ้ายังไม่เปิด */
async function ensureServer(extra: string[] = []): Promise<Info> {
  let info = await alive();
  if (info) return info;
  mkdirSync(store.home(), { recursive: true });
  const log = openSync(join(store.home(), "server.log"), "a");
  Bun.spawn([process.execPath, import.meta.path, "serve", ...extra], { stdio: ["ignore", log, log], detached: true }).unref();
  for (let i = 0; i < 50 && !info; i++) { await Bun.sleep(100); info = await alive(); }
  if (!info) throw new Error(`เปิด server ไม่สำเร็จ ดู ${join(store.home(), "server.log")}`);
  return info;
}

/** ก่อนใช้เครื่องมือ ส่งเฉพาะที่กฎต้องดู เนื้อไฟล์ส่งเฉพาะแผนของ Orchestrator */
const before = (g: any = {}) => ({
  description: g.description, subagent_type: g.subagent_type, model: g.model, name: g.name, command: g.command,
  file_path: g.file_path, notebook_path: g.notebook_path,
  content: /[\\/]\.stili[\\/]plan\.json$/.test(g.file_path ?? "") ? g.content : undefined,
});

/** hook ของ Claude Code: ส่งเหตุการณ์ให้ server ทุกความผิดพลาดต้องเงียบ terminal ต้องทำงานต่อได้ */
async function hook() {
  // agent ของ stili เองและการรันแบบไม่โต้ตอบไม่ต้องเชื่อม
  if (process.env.STILI_AGENT || process.env.CLAUDE_CODE_ENTRYPOINT?.startsWith("sdk")) return;
  const i = JSON.parse(await Bun.stdin.text());
  let info = store.readJson<Info | null>(serverFile(), null);
  const used = i.tool_calls?.at(-1);
  const starting = i.hook_event_name === "SessionStart" && store.config().autoStart && store.ownAccount(process.env.CLAUDE_CONFIG_DIR ?? "");
  if (starting) {
    store.rememberConfigDir(process.env.CLAUDE_CONFIG_DIR ?? "");
    try { if (i.cwd) store.addRepo(i.cwd); } catch {}
    info = await ensureServer();
  }
  if (!info) return;
  const res = await fetch(`http://127.0.0.1:${info.port}/api/hook`, {
    method: "POST",
    headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
    // ส่งเฉพาะที่ใช้ ผลของ tool อาจใหญ่มาก
    body: JSON.stringify({
      hook_event_name: i.hook_event_name, session_id: i.session_id, cwd: i.cwd, agent_id: i.agent_id,
      source: i.source, tool_name: i.tool_name,
      tool_input: i.hook_event_name === "PreToolUse" ? before(i.tool_input) : i.tool_input,
      orchestrates: true,
      worker: process.env.STILI_WORKER === "1",
      arctri: fromEnv(process.env),
      // บล็อกสรุปผลอยู่ท้ายคำตอบ จึงเก็บจากท้าย
      last_assistant_message: i.last_assistant_message?.slice(-6000),
      agent_type: i.agent_type,
      background_tasks: i.background_tasks?.map((t: any) => ({ type: t.type, status: t.status })),
      tool: used && `${used.tool_name} ${used.tool_input?.file_path?.split("/").pop() ?? used.tool_input?.command ?? used.tool_input?.pattern ?? ""}`.slice(0, 80),
      prompt: i.prompt?.slice(0, 2000),
      edited: i.tool_calls?.some((c: any) => /^(Edit|Write|NotebookEdit)$/.test(c.tool_name)),
      config_dir: process.env.CLAUDE_CONFIG_DIR ?? "",
    }),
    signal: AbortSignal.timeout(i.hook_event_name === "PermissionRequest" ? 3_500_000 : 4000),
    timeout: false,
  } as RequestInit);
  let { output } = (await res.json()) as { output?: object | null };
  // systemMessage แสดงให้ผู้ใช้เห็นโดยไม่เข้า context ของ model ลิงก์มี token
  if (starting && i.source === "startup") output = { ...output, systemMessage: `stili: ${link(info)}` };
  if (output) console.log(JSON.stringify(output));
}

/** hook แบบ asyncRewake: รอข้อความจากหน้าเว็บ แล้วออกด้วยรหัส 2 เพื่อปลุก session */
async function wake() {
  if (process.env.STILI_AGENT || process.env.CLAUDE_CODE_ENTRYPOINT?.startsWith("sdk")) return;
  const i = JSON.parse(await Bun.stdin.text());
  const end = Date.now() + 23 * 3600_000;
  while (Date.now() < end && process.ppid > 1) {
    const info = store.readJson<Info | null>(serverFile(), null);
    if (info) try {
      const res = await fetch(`http://127.0.0.1:${info.port}/api/wake`, {
        method: "POST",
        headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
        body: JSON.stringify({ orchestrates: true, worker: process.env.STILI_WORKER === "1", arctri: fromEnv(process.env), hook_event_name: i.hook_event_name, session_id: i.session_id, cwd: i.cwd, config_dir: process.env.CLAUDE_CONFIG_DIR ?? "" }),
        signal: AbortSignal.timeout(280_000),
      });
      if (res.ok) {
        const { message, done } = (await res.json()) as { message: string | null; done?: boolean };
        if (message) { console.error(message); process.exit(2); }
        if (done) return;
        continue;
      }
    } catch {}
    // server ปิดอยู่หรือกำลังเปิดใหม่
    await Bun.sleep(3000);
  }
}

/** เปิด claude ตัวจริงในแท็บนี้ให้เป็นคนงานของบอร์ด */
async function work(extra: string[]) {
  const p = store.addProject(process.cwd(), { gitOnly: true });
  await ensureServer();
  const env = Object.fromEntries(Object.entries(process.env).filter(
    ([k, v]) => v !== undefined && k !== "STILI_AGENT" && !(process.env.CLAUDECODE && (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_"))),
  )) as Record<string, string>;
  env.STILI_WORKER = "1";
  const only = store.account();
  if (only === "") delete env.CLAUDE_CONFIG_DIR;
  else if (only) env.CLAUDE_CONFIG_DIR = only;
  store.rememberConfigDir(env.CLAUDE_CONFIG_DIR ?? "");
  // Arctri ติด hook ของตัวเองผ่านฟังก์ชัน claude ใน shell ซึ่งเราไม่ได้เรียกผ่าน
  const arctri = [
    ...(env.ARCTRI_CLAUDE_SETTINGS && existsSync(env.ARCTRI_CLAUDE_SETTINGS) ? ["--settings", env.ARCTRI_CLAUDE_SETTINGS] : []),
    ...(env.ARCTRI_CLAUDE_SETTINGS && env.ARCTRI_MCP_CONFIG ? [`--mcp-config=${env.ARCTRI_MCP_CONFIG}`] : []),
    ...(env.ARCTRI_CLAUDE_SETTINGS && env.ARCTRI_PLUGIN_DIR && existsSync(env.ARCTRI_PLUGIN_DIR) ? [`--plugin-dir=${env.ARCTRI_PLUGIN_DIR}`] : []),
  ];
  console.log(`stili: คนงานของ ${p.name} การ์ดในคิวจะเข้ามาที่แท็บนี้ (ออกด้วย /exit)`);
  const child = Bun.spawn([process.env.STILI_CLAUDE ?? "claude", "--permission-mode", "acceptEdits", ...arctri, ...extra], { env, stdio: ["inherit", "inherit", "inherit"] });
  // Ctrl+C เป็นของ claude
  process.on("SIGINT", () => {});
  process.exit(await child.exited);
}

async function main([cmd, ...args]: string[]) {
  if (cmd === "hook") {
    await hook().catch(() => {});
  } else if (cmd === "wake") {
    await wake().catch(() => {});
  } else if (cmd === "work") {
    await work(args);
  } else if (tty.has(cmd, args)) {
    await tty.run(cmd!, args, await alive());
  } else if (cmd === "serve") {
    // ความผิดพลาดของงานเดียวต้องไม่ปิดบอร์ดและงานอื่น ๆ
    for (const event of ["uncaughtException", "unhandledRejection"] as const) process.on(event, (e) => console.error(new Date().toISOString(), event, e));
    const { createServer } = await import("../src/server");
    const info = { pid: process.pid, port: Number(flag(args, "--port") ?? process.env.STILI_PORT ?? 4777), token: store.token() };
    const s = createServer(info);
    store.writeJson(serverFile(), { ...info, port: s.port });
    console.log(link({ ...info, port: s.port }));
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { s.stop(); process.exit(0); });
  } else if (cmd === "open") {
    store.rememberConfigDir(process.env.CLAUDE_CONFIG_DIR ?? "");
    try { console.log(`เพิ่มโปรเจกต์: ${store.addProject(process.cwd(), { gitOnly: true }).name}`); }
    catch { console.log("โฟลเดอร์นี้ไม่ใช่ git repo จึงไม่ได้เพิ่มเป็นโปรเจกต์"); }
    const info = await ensureServer(args.filter((a) => a !== "--no-browser"));
    console.log(link(info));
    if (!args.includes("--no-browser")) Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", link(info)]);
  } else if (cmd === "run") {
    // stdin: บรรทัดแรกชื่อทีม บรรทัดสองหัวข้อ ที่เหลือรายละเอียด
    const [name = "", title = "", ...rest] = (await Bun.stdin.text()).trim().split("\n");
    const { autoTeam, team, teams } = await import("../src/teams");
    const auto = name.trim() === "auto";
    const picked = auto ? autoTeam() : team(name.trim());
    if (!picked) throw new Error(`ไม่พบทีม "${name.trim()}" ใช้ auto หรือ: ${teams().map((t) => t.name).join(", ")}`);
    const t = store.addTask(store.addProject(process.cwd()), { title, body: rest.join("\n").trim(), source: "cli", team: picked, auto });
    console.log(`เข้าคิวแล้ว ${t.id}: ${t.title} (${picked.name}, ${t.place === "folder" ? "โฟลเดอร์จริง" : "worktree แยก"})`);
    if (!(await alive())) console.log("server ยังไม่เปิด ใช้ /stili:web เพื่อให้เริ่มทำงาน");
  } else if (cmd === "add") {
    // stdin: บรรทัดแรกชื่อการ์ด ที่เหลือรายละเอียด ลง Backlog ของโปรเจกต์ที่โฟลเดอร์นี้อยู่
    const [title = "", ...rest] = (await Bun.stdin.text()).trim().split("\n");
    const body = rest.join("\n").trim();
    const info = await alive();
    if (info) {
      // ให้ server เป็นคนเขียน ไม่ให้สองโปรแกรมเขียนไฟล์งานชนกัน
      const res = await fetch(`http://127.0.0.1:${info.port}/api/tasks`, {
        method: "POST", headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: process.cwd(), title, body, backlog: true }),
      });
      const t = (await res.json()) as { key?: string; error?: string };
      if (!res.ok) throw new Error(t.error);
      console.log(`เพิ่มลง Backlog แล้ว ${t.key}: ${title}`);
    } else {
      const { autoTeam } = await import("../src/teams");
      const p = store.addProject(process.cwd());
      const t = store.addTask(p, { title, body, source: "cli", team: autoTeam(), auto: true, backlog: true, openedBy: { kind: "terminal" } });
      console.log(`เพิ่มลง Backlog แล้ว ${store.taskKey(p, t)}: ${t.title} (server ยังไม่เปิด ใช้ /stili:web)`);
    }
  } else if (cmd === "status") {
    const { teams } = await import("../src/teams");
    const low = diskWarning();
    if (low) console.log(low);
    console.log((await alive()) ? "server: เปิดอยู่" : "server: ปิดอยู่");
    console.log(`ทีม: ${teams().map((t) => t.name).join(", ")}`);
    for (const p of store.projects()) {
      console.log(`\n${p.name} (${p.path})`);
      for (const t of store.tasks(p).slice(-15))
        console.log(`  ${t.status.padEnd(9)} [${t.team.name}] ${t.title}${t.prUrl ? ` ${t.prUrl}` : t.reason ? ` — ${t.reason}` : t.ws?.branch ? ` (${t.ws.branch})` : ""}`);
    }
  } else if (cmd === "stop" && !args.length) {
    const info = await alive();
    if (!info) return console.log("server ไม่ได้เปิดอยู่");
    process.kill(info.pid, "SIGTERM");
    unlinkSync(serverFile());
    console.log("ปิด server แล้ว");
  } else {
    console.log(`ใช้: stili open|serve|run|add|status|stop\n${tty.HELP}`);
  }
}

await main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });

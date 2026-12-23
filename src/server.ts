import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as git from "./git";
import type { Role } from "./policy";
import { Run, type Deps } from "./runner";
import * as store from "./store";
import { summarize } from "./summarizer";

const ROLES = ["orchestrator", "worker", "advisor"];
const WEB = join(import.meta.dir, "..", "web");
const FILES: Record<string, string> = { "/": "index.html", "/app.js": "app.js", "/style.css": "style.css" };

export function createServer(opts: { port: number; token: string; deps?: Partial<Deps>; poll?: boolean }) {
  let run: Run | null = null;
  let fresh: { role: string; kind: string; text: string }[] = [];
  let history: typeof fresh = [];
  const clients = new Set<ReadableStreamDefaultController>();
  let issueError = "";

  const emit = (type: string, data: any) => {
    if (type === "event") { fresh.push(data); history.push(data); history = history.slice(-60); }
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) try { c.enqueue(msg); } catch { clients.delete(c); }
  };

  const notify = (text: string) => {
    if (process.platform !== "darwin" || opts.deps) return;
    Bun.spawn(["osascript", "-e", "on run a", "-e", 'display notification (item 1 of a) with title "stili"', "-e", "end run", text]);
  };

  async function tick() {
    if (run || !store.config().loop) return;
    const task = store.allTasks().find((t) => t.status === "queued");
    const project = task && store.project(task.projectId);
    if (!task || !project) return;
    fresh = []; history = [];
    const current = (run = new Run(task, project, {
      ...opts.deps,
      emit: (type, data) => {
        emit(type, data);
        if (type === "question") notify(`รอคุณตอบ: ${task.title}`);
      },
    }));
    current.start().finally(async () => {
      if (current.task.status === "escalated") notify(`ต้องให้คนดู: ${task.title}`);
      await refreshSummary(current);
      run = null;
      emit("state", {});
    });
    emit("state", {});
  }

  let summarizing = false;
  async function refreshSummary(r: Run) {
    if (summarizing || opts.deps || !fresh.length) return;
    summarizing = true;
    fresh = [];
    const s = await summarize(r.task.title, history).catch(() => null);
    summarizing = false;
    if (s) { Object.assign(r.task, store.updateTask(r.task.id, { summary: s })); emit("state", {}); }
  }

  async function pollIssues() {
    if (!store.config().loop) return;
    for (const p of store.projects()) {
      try {
        const issues = await git.labeledIssues(p, store.config().label);
        const seen = new Set(store.tasks(p).map((t) => t.issue));
        for (const i of issues) if (!seen.has(i.number)) store.addTask(p, { title: i.title, body: i.body, source: "github", issue: i.number });
        if (issues.length) emit("state", {});
      } catch (e) {
        issueError = `${p.name}: ${(e as Error).message}`; // repo ที่ไม่มี GitHub remote ยังใช้คิวจากเว็บได้
      }
    }
  }

  // งานที่ค้างเป็น running จาก server ตัวก่อน
  for (const t of store.allTasks().filter((t) => t.status === "running"))
    store.updateTask(t.id, { status: "stopped", reason: "server ถูกปิดระหว่างทำงาน กดเข้าคิวใหม่ได้" });

  const timers = [setInterval(tick, 1500), setInterval(() => run && refreshSummary(run), 30_000)];
  if (opts.poll !== false) { timers.push(setInterval(pollIssues, 60_000)); pollIssues(); }

  const state = () => ({
    projects: store.projects(),
    tasks: store.allTasks(),
    config: store.config(),
    running: run ? { taskId: run.task.id, agents: run.states(), questions: run.questions } : null,
    issueError,
  });

  const json = (v: unknown, status = 200) => Response.json(v as any, { status });

  async function api(path: string, body: any): Promise<Response> {
    if (path === "/api/projects") return json(store.addProject(String(body.path)));
    if (path === "/api/tasks") {
      const p = store.project(body.projectId);
      if (!p) return json({ error: "ไม่พบโปรเจกต์" }, 404);
      const t = store.addTask(p, { title: String(body.title ?? ""), body: String(body.body ?? ""), source: "web" });
      emit("state", {});
      return json(t);
    }
    if (path === "/api/loop") { store.saveConfig({ loop: !!body.on }); emit("state", {}); return json({ ok: true }); }
    if (path === "/api/requeue") {
      if (run?.task.id === body.taskId) return json({ error: "งานกำลังรัน" }, 409);
      store.updateTask(body.taskId, { status: "queued", reason: undefined });
      emit("state", {});
      return json({ ok: true });
    }
    if (path === "/api/stop") {
      if (run?.task.id === body.taskId) run!.stop();
      else store.updateTask(body.taskId, { status: "stopped", reason: "ผู้ใช้สั่งหยุด" });
      emit("state", {});
      return json({ ok: true });
    }
    if (!run) return json({ error: "ไม่มีงานที่กำลังรัน" }, 409);
    if (path === "/api/answer") return run.answer(body.id, body) ? json({ ok: true }) : json({ error: "คำถามนี้ปิดแล้ว" }, 404);
    if (path === "/api/say" || path === "/api/interrupt") {
      if (run.task.id !== body.taskId || !ROLES.includes(body.role)) return json({ error: "ไม่พบ agent" }, 404);
      if (path === "/api/say") run.say(body.role as Role, String(body.text));
      else run.interrupt(body.role as Role);
      emit("state", {});
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      // กัน DNS rebinding และเว็บอื่นยิงคำสั่งเข้ามาที่ localhost
      const hosts = [`127.0.0.1:${server.port}`, `localhost:${server.port}`];
      const host = req.headers.get("host") ?? "";
      if (!hosts.includes(host)) return new Response("bad host", { status: 403 });
      const cookie = `stili_${server.port}=${opts.token}`;
      if (url.searchParams.get("token") === opts.token)
        return new Response(null, { status: 302, headers: { location: "/", "set-cookie": `${cookie}; HttpOnly; SameSite=Strict; Path=/` } });
      const authed = (req.headers.get("cookie") ?? "").split("; ").includes(cookie)
        || req.headers.get("authorization") === `Bearer ${opts.token}`;
      if (!authed) return new Response("เปิดด้วย /stili:web เพื่อรับลิงก์เข้าใช้งาน", { status: 401, headers: { "content-type": "text/plain; charset=utf-8" } });

      if (req.method === "POST") {
        const origin = req.headers.get("origin");
        if ((origin && origin !== `http://${host}`) || !req.headers.get("content-type")?.startsWith("application/json"))
          return json({ error: "forbidden" }, 403);
        try { return await api(url.pathname, await req.json()); } catch (e) { return json({ error: (e as Error).message }, 400); }
      }
      if (url.pathname === "/api/state") return json(state());
      if (url.pathname === "/api/log") {
        const t = store.findTask(url.searchParams.get("task") ?? "");
        const p = t && store.project(t.projectId);
        if (!t || !p) return json([]);
        const f = join(store.stiliDir(p), "logs", `${t.id}.jsonl`);
        return json(existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").slice(-300).map((l) => JSON.parse(l)) : []);
      }
      if (url.pathname === "/api/stream") {
        let me: ReadableStreamDefaultController;
        return new Response(
          new ReadableStream({ start(c) { me = c; clients.add(c); c.enqueue(": ok\n\n"); }, cancel() { clients.delete(me); } }),
          { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
        );
      }
      const file = FILES[url.pathname];
      if (file) return new Response(Bun.file(join(WEB, file)), { headers: { "content-security-policy": "default-src 'self'", "referrer-policy": "no-referrer" } });
      return new Response("not found", { status: 404 });
    },
  });

  return {
    port: server.port!,
    tick,
    stop() { timers.forEach(clearInterval); run?.stop("server ปิด"); server.stop(true); },
  };
}

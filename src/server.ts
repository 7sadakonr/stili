import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Flow } from "./flow";
import * as git from "./git";
import { CONTINUE, Run, type Deps } from "./runner";
import { Terminals } from "./sessions";
import * as store from "./store";
import { summarize } from "./summarizer";
import * as teams from "./teams";

const WEB = join(import.meta.dir, "..", "web");
const FILES: Record<string, string> = { "/": "index.html", "/app.js": "app.js", "/style.css": "style.css" };

interface Live { run: Run; fresh: any[]; history: any[]; summarizing: boolean }

export function createServer(opts: { port: number; token: string; deps?: Partial<Deps>; list?: ConstructorParameters<typeof Terminals>[0]["list"]; wakeHoldMs?: number }) {
  const live = new Map<string, Live>();
  const clients = new Set<ReadableStreamDefaultController>();

  const emit = (type: string, data: any) => {
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) try { c.enqueue(msg); } catch { clients.delete(c); }
  };
  const changed = () => emit("state", {});

  const notify = (text: string) => {
    if (process.platform !== "darwin" || opts.deps) return;
    Bun.spawn(["osascript", "-e", "on run a", "-e", 'display notification (item 1 of a) with title "stili"', "-e", "end run", text]);
  };

  async function refreshSummary(l: Live) {
    if (l.summarizing || opts.deps || !l.fresh.length) return;
    l.summarizing = true;
    l.fresh = [];
    const s = await summarize(l.run.task.title, l.history).catch(() => null);
    l.summarizing = false;
    if (s) { Object.assign(l.run.task, store.updateTask(l.run.task.id, { summary: s })); changed(); }
  }

  const terminals: Terminals = new Terminals({
    // claude ที่เปิดอยู่ก่อนติดตั้งไม่มี hook จึงเพิ่มโปรเจกต์จากรายการ session ด้วย
    changed: () => {
      for (const s of terminals.view()) try { if (s.cwd) store.addRepo(s.cwd); } catch {}
      changed();
    },
    list: opts.list,
    exclude: () => new Set(store.allTasks().flatMap((t) => Object.values(t.sessions ?? {}))),
    stopped: (sid, last) => {
      for (const t of cliTasks(sid, "running")) {
        store.updateTask(t.id, { status: "done", reason: undefined, summary: { doing: "-", result: last || "(ไม่มีข้อความ)", failed: "-" } });
        notify(`เสร็จแล้ว: ${t.title}`);
        changed();
      }
    },
    ended: (sid) => {
      for (const t of [...cliTasks(sid, "running"), ...cliTasks(sid, "queued")]) {
        store.updateTask(t.id, { status: "stopped", reason: "claude ใน terminal ถูกปิดก่อนงานเสร็จ", followup: undefined });
        changed();
      }
    },
  });

  const cliTasks = (sid: string, status: store.Status) => store.allTasks().filter((t) => t.session === sid && t.status === status);

  /** ส่งงานเข้า claude ใน terminal เมื่อ session นั้นว่าง ครั้งละหนึ่งงาน */
  function deliver(tasks: store.Task[]) {
    for (const t of tasks) {
      if (cliTasks(t.session!, "running").length) continue;
      const p = store.project(t.projectId)!;
      const text = t.followup?.text ?? `งาน ${store.taskKey(p, t)}: ${t.title}\n\n${t.body}\n\nทำงานนี้ให้เสร็จ แล้วสรุปสั้น ๆ ว่าทำอะไรและตรวจอย่างไร`;
      if (terminals.push(t.session!, text)) {
        store.updateTask(t.id, { status: "running", reason: undefined, followup: undefined });
        changed();
      }
    }
  }

  function start(task: store.Task, project: store.Project) {
    const l: Live = { fresh: [], history: [], summarizing: false } as any;
    l.run = new (task.auto ? Flow : Run)(task, project, {
      ...opts.deps,
      emit: (type, data: any) => {
        if (type === "event") { l.fresh.push(data); l.history = [...l.history, data].slice(-60); }
        emit(type, data);
        if (type === "question") notify(`รอคุณตอบ: ${data.task}`);
      },
    });
    live.set(task.id, l);
    l.run.start().finally(async () => {
      if (l.run.task.status === "escalated") notify(`ต้องให้คนดู: ${task.title}`);
      else if (["done", "pr"].includes(l.run.task.status)) notify(`เสร็จแล้ว: ${task.title}`);
      // เอาออกก่อนสรุป ข้อความที่ส่งตอนนี้ต้องเปิดรอบใหม่ ไม่ใช่ไปถึง agent ที่ปิดแล้ว
      live.delete(task.id);
      changed();
      await refreshSummary(l);
    });
    changed();
  }

  /** ความสำคัญก่อน แล้วตามลำดับในคอลัมน์ */
  const queueOrder = (a: store.Task, b: store.Task) =>
    store.priority(a.priority) - store.priority(b.priority) || (a.order ?? a.createdAt) - (b.order ?? b.createdAt);

  function tick() {
    const max = store.config().maxTasks;
    const all = store.allTasks();
    const finished = new Set(all.filter((t) => t.status === "closed").map((t) => t.id));
    const ready = all.filter((t) => t.status === "queued" && !(t.waitUntil! > Date.now()) && (t.blockedBy ?? []).every((b) => finished.has(b)));
    deliver(ready.filter((t) => t.session).sort(queueOrder));
    for (const task of ready.filter((t) => !t.session).sort(queueOrder)) {
      if (live.size >= max) return;
      if (live.has(task.id)) continue;
      // โฟลเดอร์จริงแก้ได้ทีละงาน
      if (task.place === "folder" && [...live.values()].some((l) => l.run.task.projectId === task.projectId && l.run.task.place === "folder")) continue;
      const project = store.project(task.projectId);
      if (project) start(task, project);
    }
  }

  // งานที่ค้างเป็น running จาก server ตัวก่อน งานที่ AI จัดทีมจำงานย่อยไว้จึงทำต่อเองได้
  // งานใน terminal ไม่ได้หยุดตาม server
  for (const t of store.allTasks().filter((t) => t.status === "running" && !t.session))
    store.updateTask(t.id, t.auto
      ? { status: "queued", followup: { member: "advisor", text: CONTINUE, resume: true } }
      : { status: "stopped", reason: "server ถูกปิดระหว่างทำงาน ส่งข้อความเพื่อทำต่อได้" });

  let sweeping = false;
  /** ย้ายงานที่ถูก merge แล้วไปเสร็จ */
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    for (const t of store.allTasks().filter((t) => (t.status === "pr" || t.status === "done") && t.place === "worktree")) {
      const project = store.project(t.projectId);
      if (!project || live.has(t.id)) continue;
      const state = await (opts.deps?.merged ?? git.merged)(project, t).catch(() => "open" as const);
      // ระหว่างรอ gh ผู้ใช้อาจสั่งงานต่อไปแล้ว
      if (state === "open" || store.findTask(t.id)?.status !== t.status) continue;
      store.updateTask(t.id, state === "merged" ? { status: "closed", reason: undefined } : { status: "stopped", reason: "PR ถูกปิดโดยไม่ merge" });
      changed();
    }
    sweeping = false;
  }

  const timers = [
    setInterval(tick, 1000),
    setInterval(() => live.forEach(refreshSummary), 30_000),
    // งานที่ส่งเข้า terminal ต้องตามสถานะแม้ไม่มีใครเปิดหน้าเว็บ
    setInterval(() => (clients.size || store.allTasks().some((t) => t.session && ["queued", "running"].includes(t.status))) && terminals.refresh(), 3000),
    setInterval(sweep, 60_000),
  ];

  const state = () => {
    const sessions = terminals.view();
    const projects = store.projects();
    return {
    projects: projects.map((p) => {
      const mine = sessions.filter((s) => (p.git === false ? s.cwd === p.path || s.cwd.startsWith(`${p.path}/`) : store.repoRoot(s.cwd) === p.path));
      return { ...p, sessions: mine.length, busy: mine.some((s) => s.status === "busy") };
    }),
    teams: teams.teams(),
    roles: teams.ROLES,
    tasks: projects.flatMap((p) => store.tasks(p).map((t) => ({ ...t, key: store.taskKey(p, t) }))).sort(queueOrder),
    running: Object.fromEntries([...live].map(([id, l]) => [id, { agents: l.run.states(), questions: l.run.questions }])),
    terminals: {
      sessions: sessions.map((s) => {
        const root = s.cwd ? store.repoRoot(s.cwd) : null;
        return { ...s, projectId: projects.find((p) => p.path === (root ?? s.cwd))?.id };
      }),
      questions: terminals.questions,
    },
    };
  };

  /** ตรวจว่างานที่รอมีจริง อยู่โปรเจกต์เดียวกัน และไม่รอกันเป็นวง */
  function blockers(p: store.Project, id: string, input: unknown): string[] {
    const list = store.tasks(p);
    const wanted = [...new Set((Array.isArray(input) ? input : []).map(String))];
    const seen = new Set<string>();
    const reaches = (from: string): boolean => {
      if (from === id) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return (list.find((t) => t.id === from)?.blockedBy ?? []).some(reaches);
    };
    for (const b of wanted) {
      if (!list.some((t) => t.id === b)) throw new Error("ไม่พบงานที่ต้องรอ");
      if (reaches(b)) throw new Error("งานรอกันเป็นวง");
    }
    return wanted;
  }

  const json = (v: unknown, status = 200) => Response.json(v as any, { status });
  const ok = () => { changed(); return json({ ok: true }); };

  async function api(path: string, body: any, signal: AbortSignal): Promise<Response> {
    if (path === "/api/hook") {
      if (typeof body.config_dir === "string") store.rememberConfigDir(body.config_dir);
      return json({ output: await terminals.hook(body, signal, clients.size > 0) });
    }
    if (path === "/api/wake") {
      if (typeof body.config_dir === "string") store.rememberConfigDir(body.config_dir);
      const sid = String(body.session_id ?? "");
      if (!sid) return json({ message: null, done: true });
      return json(await terminals.wake(sid, String(body.cwd ?? ""), signal, opts.wakeHoldMs ?? 240_000));
    }
    if (path === "/api/term/message") {
      const text = String(body.text ?? "").trim();
      if (!text) return json({ error: "ข้อความว่าง" }, 400);
      terminals.say(String(body.sessionId), text.slice(0, 4000));
      return json({ ok: true });
    }
    if (path === "/api/term/answer")
      return terminals.answer(String(body.id), body) ? json({ ok: true }) : json({ error: "คำถามนี้ปิดแล้ว" }, 404);
    if (path === "/api/projects") { store.addProject(String(body.path)); return ok(); }
    if (path === "/api/teams") { const t = teams.saveTeam(body); changed(); return json(t); }
    if (path === "/api/teams/delete") { teams.deleteTeam(String(body.id)); return ok(); }
    if (path === "/api/tasks") {
      const p = store.project(body.projectId);
      const session = body.sessionId ? String(body.sessionId) : undefined;
      const auto = !body.teamId && !session;
      const team = session ? teams.cliTeam() : auto ? teams.autoTeam() : teams.team(String(body.teamId));
      if (!p || !team) return json({ error: "ไม่พบโปรเจกต์หรือทีม" }, 404);
      if (session) {
        const s = terminals.view().find((x) => x.sessionId === session);
        if (!s || (store.repoRoot(s.cwd) ?? s.cwd) !== p.path) return json({ error: "ไม่พบ claude ตัวนั้นในโปรเจกต์นี้" }, 404);
      }
      const t = store.addTask(p, {
        title: String(body.title ?? ""), body: String(body.body ?? ""), source: "web", team, interview: !!body.interview,
        auto, session, priority: body.priority, backlog: !!body.backlog, blockedBy: blockers(p, "", body.blockedBy),
        place: session || body.place === "folder" ? "folder" : body.place === "worktree" ? "worktree" : undefined,
      });
      tick();
      changed();
      return json(t);
    }
    if (path === "/api/answer") {
      for (const l of live.values()) if (l.run.answer(String(body.id), body)) return json({ ok: true });
      return json({ error: "คำถามนี้ปิดแล้ว" }, 404);
    }

    const task = store.findTask(String(body.taskId ?? ""));
    if (!task) return json({ error: "ไม่พบงาน" }, 404);
    const run = live.get(task.id)?.run;
    if (path === "/api/tasks/update") {
      const p = store.project(task.projectId)!;
      const patch: Partial<store.Task> = {};
      if ("priority" in body) patch.priority = store.priority(body.priority);
      if ("blockedBy" in body) patch.blockedBy = blockers(p, task.id, body.blockedBy);
      Object.assign(run?.task ?? {}, store.updateTask(task.id, patch));
      tick();
      return ok();
    }
    if (path === "/api/tasks/move") {
      const to = String(body.to) as store.Status;
      const waiting = ["backlog", "queued"];
      const allowed = (waiting.includes(to) && waiting.includes(task.status))
        || (to === "closed" && ["done", "pr", "escalated", "stopped", "closed"].includes(task.status));
      if (run || !allowed) return json({ error: "ย้ายงานนี้ไปคอลัมน์นั้นไม่ได้" }, 409);
      const column = store.tasks(store.project(task.projectId)!).filter((t) => t.status === to && t.id !== task.id).sort(queueOrder);
      const at = column.findIndex((t) => t.id === body.before);
      column.splice(at < 0 ? column.length : at, 0, task);
      store.updateTask(task.id, { status: to, reason: undefined, waitUntil: undefined });
      // ลากไปวางก่อนงานที่สำคัญกว่าหรือน้อยกว่า ให้ใช้ความสำคัญเดียวกับงานนั้น
      if (at >= 0) store.updateTask(task.id, { priority: store.priority(column[at + 1]!.priority) });
      column.forEach((t, i) => store.updateTask(t.id, { order: i }));
      tick();
      return ok();
    }
    if (path === "/api/stop") {
      if (run) run.stop();
      else if (task.status === "queued" || (task.session && task.status === "running")) store.updateTask(task.id, { status: "stopped", reason: "ผู้ใช้สั่งหยุด", waitUntil: undefined, followup: undefined });
      return ok();
    }
    if (path === "/api/requeue") {
      if (run) return json({ error: "งานกำลังรัน" }, 409);
      store.updateTask(task.id, {
        status: "queued", reason: undefined, sessions: {}, followup: undefined, waitUntil: undefined, plan: undefined,
        steps: undefined, checks: undefined, setup: undefined, baseline: undefined, results: undefined,
        ...(task.auto ? { team: teams.autoTeam() } : {}),
      });
      tick();
      return ok();
    }
    if (path === "/api/say" && task.session) {
      const text = String(body.text ?? "").trim();
      if (!text) return json({ error: "ข้อความว่าง" }, 400);
      if (task.status === "running") terminals.say(task.session, text.slice(0, 4000));
      else if (task.status === "queued" || task.status === "backlog") return json({ error: "งานยังไม่เริ่ม" }, 409);
      else if (task.status === "closed") return json({ error: "งานปิดแล้ว สร้างงานใหม่" }, 409);
      else {
        store.updateTask(task.id, { status: "queued", followup: { member: "cli", text: text.slice(0, 4000) } });
        tick();
      }
      return ok();
    }
    if (path === "/api/say" || path === "/api/interrupt") {
      const member = task.team.members.find((m) => m.id === body.member);
      if (!member) return json({ error: "ไม่พบสมาชิก" }, 404);
      if (path === "/api/interrupt") {
        if (!run) return json({ error: "งานไม่ได้รันอยู่" }, 409);
        run.interrupt(member.id);
        return ok();
      }
      const text = String(body.text ?? "").trim();
      if (!text) return json({ error: "ข้อความว่าง" }, 400);
      if (run) run.say(member.id, text);
      else if (task.status === "queued" || task.status === "backlog") return json({ error: "งานยังไม่เริ่ม" }, 409);
      else if (task.status === "closed") return json({ error: "งานปิดแล้ว สร้างงานใหม่" }, 409);
      else {
        // งานจบแล้ว: เปิดต่อด้วย session เดิม
        // งานที่ AI จัดทีม ส่งให้ Advisor แบ่งงานใหม่เสมอ
        store.updateTask(task.id, { status: "queued", followup: { member: task.auto ? "advisor" : member.id, text } });
        tick();
      }
      return ok();
    }
    if (path === "/api/pr") {
      const p = store.project(task.projectId);
      if (run || !p) return json({ error: "งานกำลังรัน" }, 409);
      if (task.place !== "worktree" || !task.ws?.branch) return json({ error: "งานนี้ไม่มี branch" }, 400);
      if (!existsSync(task.ws.dir)) return json({ error: "ไม่พบ worktree ของงาน" }, 409);
      const url = await (opts.deps?.openPr ?? git.openPr)(task.ws, task, task.title, task.summary?.result ?? task.title);
      store.updateTask(task.id, { status: "pr", prUrl: url, reason: undefined });
      return ok();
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
        try { return await api(url.pathname, await req.json(), req.signal); } catch (e) { return json({ error: (e as Error).message }, 400); }
      }
      if (url.pathname === "/api/state") return json(state());
      if (url.pathname === "/api/log") {
        const t = store.findTask(url.searchParams.get("task") ?? "");
        const p = t && store.project(t.projectId);
        if (!t || !p) return json([]);
        const f = join(store.stiliDir(p), "logs", `${t.id}.jsonl`);
        return json(existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").slice(-500).map((l) => JSON.parse(l)) : []);
      }
      if (url.pathname === "/api/stream") {
        let me: ReadableStreamDefaultController;
        return new Response(
          new ReadableStream({ start(c) { me = c; clients.add(c); c.enqueue(": ok\n\n"); terminals.refresh(); }, cancel() { clients.delete(me); } }),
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
    sweep,
    stop() { timers.forEach(clearInterval); live.forEach((l) => l.run.stop("server ปิด")); server.stop(true); },
  };
}

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as arctri from "./arctri";
import * as cli from "./cli";
import { diskWatch } from "./disk";
import { Flow } from "./flow";
import * as batch from "./batch";
import * as git from "./git";
import { exhausted } from "./loop";
import { gate, REVIEWER, stepOf, WORKER, type Job } from "./gate";
import { assess, what } from "./permission";
import { CONTINUE, Run, SHUTDOWN, type Deps } from "./runner";
import { Terminals, type Sub } from "./sessions";
import * as store from "./store";
import * as sync from "./sync";
import { summarize } from "./summarizer";
import * as teams from "./teams";
import { parseReview } from "./verdict";
import { rejoin } from "./waiting";

const WEB = join(import.meta.dir, "..", "web");
const FILES: Record<string, string> = { "/": "index.html", "/app.js": "app.js", "/style.css": "style.css" };

interface Live { run: Run; fresh: any[]; history: any[]; summarizing: boolean; finished: Promise<void> }

const MAX_RETRIES = 2;
const RETRY = `ไม่มีคนเฝ้าอยู่ ห้ามถามกลับและห้ามรอใคร ให้ทำงานนี้ต่อจนจบ
- เรื่องที่ไม่ชัด เลือกทางที่ปลอดภัยและย้อนง่าย
- ถ้าวิธีเดิมไม่ผ่าน เปลี่ยนวิธี อย่าทำซ้ำแบบเดิม
- สรุปงานต้องมีหัวข้อ "ตัดสินใจเอง" บอกว่าเลือกอะไรแทนผู้ใช้และเพราะอะไร`;

export function createServer(opts: { port: number; token: string; deps?: Partial<Deps>; list?: ConstructorParameters<typeof Terminals>[0]["list"]; wakeHoldMs?: number; pickDelayMs?: number; sweepMs?: number; graceMs?: number; openMs?: number; greetMs?: number }) {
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

  /** แท็บ Arctri ที่ stili เปิดเอง id → เวลาที่เปิด */
  const opened = new Map(store.openedTabs().map((x) => [x.id, x.at]));

  const terminals: Terminals = new Terminals({
    spawned: (id) => opened.get(id),
    greetMs: opts.greetMs,
    // claude ที่เปิดอยู่ก่อนติดตั้งไม่มี hook จึงเพิ่มโปรเจกต์จากรายการ session ด้วย
    changed: () => {
      for (const s of terminals.view()) try { if (s.cwd) store.addRepo(s.cwd); } catch {}
      changed();
    },
    list: opts.list,
    exclude: () => new Set(store.allTasks().flatMap((t) => Object.values(t.sessions ?? {}))),
    stopped: (sid, last, pending) => {
      // subagent ยังทำอยู่ claude จะตอบอีกรอบเมื่อครบ
      if (pending) return;
      const running = cliTasks(sid, "running");
      for (const t of running.filter((t) => t.adopted)) finishAdopted(t, last);
      if (running.some((t) => t.adopted)) return;
      // ไม่มีงานที่กำลังทำ อาจเป็นงานที่ถามค้างแล้วคุยจบใน terminal เอง
      const mine = running.length ? running : cliTasks(sid, "escalated").filter((t) => t.awaiting === "cli").slice(-1);
      for (const t of mine) {
        if (settling.has(t.id)) continue;
        if (!running.length && !/```json/.test(last)) continue;
        settling.add(t.id);
        const tab = terminals.arctri(sid);
        // มีแท็บ Arctri ให้รายงานบนแท็บแทน เก็บข้อความไว้เผื่อรายงานไม่ได้
        const held: string[] = [];
        cli.settle({ deps: opts.deps ?? {}, changed, judged, notify: tab ? (text) => held.push(text) : notify, say: (id, text) => terminals.say(id, text) }, t, last)
          .finally(() => settling.delete(t.id))
          .then(async () => { if (tab && !(await reportSettled(tab, t.id))) held.forEach(notify); });
      }
    },
    subagents: (sid, list) => {
      for (const t of cliTasks(sid, "running")) {
        store.updateTask(t.id, { steps: t.orchestrated ? progress(list, t.steps) : stepsOf(list, t.steps) });
        changed();
      }
    },
    gate: (sid, input, agents, pending) => {
      const job = boardJob(sid);
      if (!job) return null;
      const g = gate(job, input, agents, pending, store.teamSize());
      if (!g) return null;
      const out = (permissionDecision: "allow" | "deny", permissionDecisionReason?: string) =>
        ({ deny: permissionDecision === "deny", output: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason } } });
      if ("deny" in g) {
        permit(job.task.id, { agent: agentName(agents.find((a) => a.id === input.agent_id), agents), tool: input.tool_name!, what: what(input.tool_name!, input.tool_input), behavior: "deny", by: "rule", reason: g.deny });
        return out("deny", `stili ปฏิเสธ: ${g.deny}`);
      }
      planned(job.task, g.plan);
      return out("allow");
    },
    rule: async (sid, input, agent) => {
      const job = boardJob(sid);
      if (!job) return null;
      const tool = String(input.tool_name);
      const name = agentName(agent, terminals.agents(sid));
      const p = store.project(job.task.projectId)!;
      const ctx = { root: job.root, canEdit: true, place: job.task.place };
      const r = await assess({ tool, input: input.tool_input, ctx, title: job.task.title, agent: name }, opts.deps?.judge);
      const record = { agent: name, tool, what: what(tool, input.tool_input), reason: r.reason };
      if (r.behavior !== "ask") permit(job.task.id, { ...record, behavior: r.behavior, by: r.by });
      return { ...r, answered: (allow) => permit(job.task.id, { ...record, behavior: allow ? "allow" : "deny", by: "you" }) };
    },
    prompted: (sid, text, cwd) => {
      const goal = /^\s*\/stili:goal\s+([\s\S]+)/.exec(text)?.[1]?.trim();
      if (goal) return startGoal(sid, cwd, goal);
      if (cliTasks(sid, "running").some((t) => !t.adopted)) return;
      const card = adoptedCard(sid);
      if (!card || card.status === "queued") return;
      store.updateTask(card.id, { status: "running", body: `${card.body}\n\n${text}`, reason: undefined, manual: false, hold: false, awaiting: undefined });
      changed();
    },
    worked: (sid, cwd, prompt) => {
      // การ์ดเป้าหมายที่รอส่งเข้าแชตนี้อยู่ ไม่ต้องเปิดการ์ดซ้อน
      if (cliTasks(sid, "running").length || cliTasks(sid, "queued").length || adoptedCard(sid) || !cwd) return;
      const root = store.repoRoot(cwd) ?? cwd;
      const p = store.projects().find((p) => p.path === root);
      if (!p) return;
      const title = prompt.trim().split("\n")[0]!.slice(0, 80) || "งานใน terminal";
      const t = store.addTask(p, { title, body: prompt, source: "cli", team: teams.cliTeam(), place: "folder", session: sid, openedBy: { kind: "terminal" } });
      store.updateTask(t.id, { status: "running", adopted: true, steps: stepsOf(terminals.agents(sid)) });
      changed();
    },
    interrupted: (sid) => {
      for (const t of cliTasks(sid, "running").filter((t) => t.adopted)) finishAdopted(t, "", "ถูกขัดจังหวะใน terminal");
    },
    ended: (sid) => {
      for (const t of cliTasks(sid, "running").filter((t) => t.adopted)) finishAdopted(t, "", GONE);
      for (const t of [...cliTasks(sid, "running"), ...cliTasks(sid, "queued")]) {
        if (t.status === "queued" && t.wait) {
          store.updateTask(t.id, background(t));
          changed();
          continue;
        }
        // ยังไม่ได้เริ่มและ stili เป็นคนเลือก terminal ให้ รอคิวต่อแล้วเลือกใหม่
        store.updateTask(t.id, t.status === "queued" && t.routed ? unassigned(t)
          : { status: "stopped", reason: "claude ใน terminal ถูกปิดก่อนงานเสร็จ", followup: undefined, ...(t.routed ? unassigned(t) : {}) });
        changed();
      }
    },
  });
  /** ผู้ตรวจเป้าหมายตัวล่าสุด ต้องเริ่มหลัง worker ทุกตัวจบ ไม่อย่างนั้นผลใช้ไม่ได้ */
  function judged(sid: string) {
    const list = terminals.agents(sid).filter((a) => !a.parent);
    const worked = Math.max(0, ...list.filter((a) => a.type === WORKER).map((a) => (a.status === "doing" ? Infinity : a.end ?? a.seq)));
    const last = list.filter((a) => a.type === REVIEWER && a.status === "done" && stepOf(a.title) === "goal" && a.seq > worked)
      .sort((a, b) => a.seq - b.seq).at(-1);
    return last ? { agent: last.id, report: last.report ?? "" } : null;
  }
  const settling = new Set<string>();
  /** สถานะการ์ดหลังจบรอบ งานที่ยังทำต่อหรือกลับเข้าคิวไม่ต้องรายงาน คืน false เมื่อส่งไม่ได้ */
  async function reportSettled(tab: arctri.Tab, taskId: string): Promise<boolean> {
    const t = store.findTask(taskId);
    const p = t && store.project(t.projectId);
    if (!t || !p) return true;
    const key = store.taskKey(p, t);
    if (t.status === "escalated") return arctri.report(tab, "blocked", `${key} ${t.reason?.split("\n")[0] ?? t.title}`);
    if (["done", "pr", "closed"].includes(t.status)) return arctri.report(tab, "done", `${key} ${t.title}`);
    return true;
  }
  const GONE = "terminal ถูกปิดก่อนจบรอบ";

  /** การ์ดของงานที่พิมพ์ใน terminal ที่ยังไม่ปิด คำสั่งต่อของ session เดิมต่อท้ายใบนี้ */
  /** `/stili:goal …`: การ์ดที่แชตเดิมรับไปวนทำจนถึงเป้าหมายแล้วเปิด PR */
  function startGoal(sid: string, cwd: string, goal: string) {
    let p: store.Project;
    try { p = store.addProject(store.repoRoot(cwd) ?? cwd, { gitOnly: true }); }
    catch (e) { return console.error(`/stili:goal ใช้ได้ในโฟลเดอร์ git: ${(e as Error).message}`); }
    store.addTask(p, {
      title: goal.split("\n")[0]!.slice(0, 80), body: `เป้าหมาย: ${goal}\n\nทำจนถึงเป้าหมายนี้จริง ตรวจด้วยการรันและอ่านผลก่อนสรุปว่าเสร็จ`,
      source: "cli", team: teams.autoTeam(), auto: true, session: sid, goal: true, openedBy: { kind: "terminal" },
    });
    changed();
  }

  const adoptedCard = (sid: string) => store.allTasks().filter((t) => t.adopted && t.session === sid && t.status !== "closed").at(-1);
  function finishAdopted(t: store.Task, last: string, reason?: string) {
    store.updateTask(t.id, { status: "done", reason, summary: last ? { doing: "-", result: last.slice(-4000), failed: "-" } : t.summary });
    changed();
  }
  const stepsOf = (list: Sub[], old: store.Step[] = []): store.Step[] => [
    ...old.filter((s) => !list.some((a) => a.id === s.id)),
    ...list.map((a) => ({ id: a.id, title: a.title, accept: "", instructions: "", after: [], status: a.status, attempts: 0, isolated: false, report: a.report })),
  ];
  /** งานจากบอร์ดที่ session นี้กำลังทำ งานที่ผู้ใช้พิมพ์เองไม่นับ */
  function boardJob(sid: string): Job | undefined {
    const task = cliTasks(sid, "running").find((t) => !t.adopted);
    const root = task && (task.ws?.dir ?? store.project(task.projectId)?.path);
    return task && root ? { task, root, orchestrate: !!task.orchestrated && !task.syncing } : undefined;
  }
  /** ชื่อสั้นของ agent ในรายการสิทธิ์ เช่น w1/coder */
  function agentName(a: Sub | undefined, all: Sub[]): string {
    if (!a) return "Orchestrator";
    const short = a.type.replace(/^stili:/, "") || a.title;
    const parent = all.find((x) => x.id === a.parent);
    if (parent) return `${stepOf(parent.title)}/${short}`;
    return a.type === WORKER ? stepOf(a.title) : a.type === REVIEWER ? a.title : short;
  }
  function permit(taskId: string, entry: Omit<store.Permit, "id" | "at">) {
    const t = store.findTask(taskId);
    if (!t) return;
    store.updateTask(taskId, { permissions: [...(t.permissions ?? []), { id: store.newId(), at: Date.now(), ...entry }].slice(-100) });
    changed();
  }
  /** แผนของ Orchestrator กลายเป็นงานย่อยบนการ์ด งานเดิมที่ id และชื่อตรงกันคงสถานะ */
  function planned(t: store.Task, plan: { checks: string[]; tasks: { id: string; title: string; accept: string; instructions: string; after: string[]; role: string; model: string }[] }) {
    const steps: store.Step[] = plan.tasks.map((x) => {
      const old = t.steps?.find((s) => s.id === x.id && s.title === x.title);
      return old ?? { id: x.id, title: x.title, accept: x.accept, instructions: x.instructions, after: x.after, role: x.role, status: "todo", attempts: 0, isolated: false };
    });
    const base = teams.autoTeam();
    const team = { ...t.team, name: base.name, members: [...base.members, ...plan.tasks.map((x) => teams.worker(x.id, x.title, x.role, x.model))] };
    // แผนใหม่แทนคำสั่งตรวจเดิม ไม่อย่างนั้น Orchestrator ถอนคำสั่งที่ใส่ผิดไม่ได้
    store.updateTask(t.id, { steps, team, checks: plan.checks });
    changed();
  }
  /** สถานะงานย่อยจาก worker และผลตรวจล่าสุด */
  const progress = (list: Sub[], old: store.Step[] = []): store.Step[] => old.map((step) => {
    const mine = (type: string) => list.filter((a) => a.type === type && !a.parent && stepOf(a.title) === step.id);
    const worker = mine(WORKER).at(-1);
    const reviews = mine(REVIEWER);
    const last = reviews.at(-1);
    if (!worker && !last) return step;
    const next: store.Step = { ...step, note: undefined };
    if (worker) {
      next.team = list.filter((a) => a.parent === worker.id).map((a) => ({ id: a.id, role: a.type.replace(/^stili:/, ""), title: a.title, status: a.status, model: a.model }));
      next.report = worker.report ?? step.report;
    }
    next.attempts = reviews.filter((r) => r.status === "done" && !parseReview(r.report ?? "")?.pass).length;
    if (worker?.status === "doing") return { ...next, status: "doing", note: worker.activity === "รอทีมย่อย" ? worker.activity : undefined };
    // ผลตรวจก่อน worker รอบล่าสุดใช้ไม่ได้แล้ว
    if (!last || (worker && last.seq < worker.seq)) return { ...next, status: "doing", note: "รอตรวจ" };
    if (last.status === "doing") return { ...next, status: "doing", note: "กำลังตรวจ" };
    const verdict = parseReview(last.report ?? "");
    return verdict?.pass ? { ...next, status: "done" } : { ...next, status: "failed", note: verdict?.reason || "ผู้ตรวจไม่ได้ให้ผล" };
  });

  /** หยุด claude ใน terminal จริง และงานย่อยที่ค้างบนการ์ด */
  function stopTerminal(sid: string) {
    terminals.interrupt(sid);
    for (const t of cliTasks(sid, "running")) {
      store.updateTask(t.id, {
        status: "stopped", reason: "ผู้ใช้สั่งหยุด", followup: undefined, waitUntil: undefined, startNow: false,
        steps: t.steps?.map((s) => (s.status === "doing" ? { ...s, status: "failed" as const } : s)),
      });
    }
  }

  /** ปล่อยงานที่ stili เลือก terminal ให้ เพื่อให้เลือกใหม่ได้ */
  const unassigned = (t: store.Task): Partial<store.Task> => ({
    session: undefined, routed: false, steps: undefined,
    followup: t.followup && { member: t.team.members.find((m) => m.lead)!.id, text: t.followup.text },
  });

  /** งานของ terminal ที่ปิดไปแล้วให้ทีมเบื้องหลังทำต่อใน worktree เดิม */
  function background(t: store.Task, text = t.followup?.text): Partial<store.Task> {
    const team = t.auto ? t.team : teams.autoTeam();
    return {
      session: undefined, routed: false, steps: undefined, auto: true, team,
      followup: text ? { member: team.members.find((m) => m.lead)!.id, text } : undefined,
    };
  }

  const cliTasks = (sid: string, status: store.Status) => store.allTasks().filter((t) => t.session === sid && t.status === status);

  const delivering = new Set<string>();
  /** ส่งงานเข้า claude ใน terminal เมื่อ session นั้นว่าง ครั้งละหนึ่งงาน */
  async function deliver(t: store.Task) {
    const sid = t.session!;
    if (delivering.has(sid) || cliTasks(sid, "running").length || !terminals.ready(sid)) return;
    const p = store.project(t.projectId)!;
    delivering.add(sid);
    // ระหว่างเตรียมโฟลเดอร์ การ์ดอาจถูกลากออกไปแล้ว
    const mine = () => {
      const now = store.findTask(t.id);
      return now?.status === "queued" && now.session === sid ? now : undefined;
    };
    try {
      let ws = t.ws ?? await prepare(p, t);
      let now = mine();
      if (!now) return;
      let text = now.followup?.text;
      if (now.wait) {
        // กันไม่ให้ทีมเบื้องหลังเริ่มใน worktree นี้ระหว่างรวม
        updating.add(t.id);
        const r = await rejoin(p, { wait: now.wait, waited: now.waited, followup: now.followup }, ws).finally(() => updating.delete(t.id));
        ({ ws, text } = r);
        store.updateTask(t.id, { ws });
        now = mine();
        if (!now) return;
      }
      now.ws = ws;
      // session ที่ยังไม่ reload plugin ใช้คำสั่งงานแบบเดิม
      now.orchestrated = terminals.orchestrates(sid);
      terminals.reset(sid);
      // ตัวใหม่ที่รับงานต่อต้องได้คำสั่งเต็ม ตัวเดิมได้แค่ข้อความต่อ
      const same = now.adopted || now.seenBy === sid;
      const started = !!t.ws || !!now.summary;
      const message = text && same ? cli.again(p, now, text) : !same && started ? cli.resume(p, now, text === CONTINUE ? "" : text ?? "") : cli.brief(p, now);
      if (terminals.push(sid, message)) {
        store.updateTask(t.id, { orchestrated: now.orchestrated, seenBy: sid, status: "running", ws, round: 0, goalAsked: undefined, reason: undefined, followup: undefined, startNow: false, manual: false, awaiting: undefined, wait: undefined, ...(text && same ? {} : { steps: undefined }) });
        changed();
        const tab = terminals.arctri(sid);
        if (tab && !now.adopted) void arctri.report(tab, "working", `${store.taskKey(p, now)} ${now.title} · ${ws.branch ?? "โฟลเดอร์จริง"}`);
      }
    } catch (e) {
      if (!mine()) return;
      store.updateTask(t.id, { status: "escalated", reason: (e as Error).message });
      changed();
    } finally {
      delivering.delete(sid);
    }
  }

  const tabs = () => store.config().run === "tabs";
  const startedAt = Date.now();
  /** แท็บที่เปิดค้างอยู่ใช้เวลาครู่หนึ่งกว่าจะรายงานตัวกับ server ที่เพิ่งเปิด */
  const warmingUp = () => Date.now() - startedAt < (opts.graceMs ?? 15_000);
  const sessionsOf = (p: store.Project) => terminals.view().filter((s) => s.cwd && (store.repoRoot(s.cwd) ?? s.cwd) === p.path);
  const hasWorker = (p: store.Project) => sessionsOf(p).some((s) => s.worker);
  /** งานที่ต้องรอแท็บคนงาน: มีแท็บของโปรเจกต์นี้อยู่แต่ยังไม่ว่าง ไม่มีแท็บเลยจึงทำเบื้องหลัง */
  const forTabs = (t: store.Task) => tabs() && !!t.auto && !t.background && (warmingUp() || hasWorker(store.project(t.projectId)!));

  /** โปรเจกต์ที่กำลังเปิดแท็บคนงาน และโปรเจกต์ที่เพิ่งเปิดไม่สำเร็จ (เวลาที่ลองใหม่ได้) */
  const opening = new Map<string, { at: number; id?: string }>();
  const openFailed = new Map<string, number>();
  let shutdown = false;
  function failOpening(p: store.Project, reason: string) {
    opening.delete(p.id);
    openFailed.set(p.id, Date.now() + 5 * 60_000);
    console.error(`เปิดแท็บคนงานของ ${p.name} ใน Arctri ไม่สำเร็จ: ${reason}`);
  }

  /** เปิดแท็บคนงานใน Arctri เมื่อไม่พอ คืน true ถ้าการ์ดต้องรอแท็บที่กำลังเปิด */
  function openingTab(t: store.Task): boolean {
    if (!tabs() || !t.auto || t.background || warmingUp()) return false;
    const max = store.config().arctriTabs;
    if (!(max > 0)) return false;
    const p = store.project(t.projectId)!;
    if (t.place === "folder" && store.tasks(p).some((o) => o.status === "running" && o.place === "folder" && !o.adopted)) return false;
    const sessions = sessionsOf(p);
    const workers = sessions.filter((s) => s.worker);
    const pending = opening.get(p.id);
    if (pending) {
      if (pending.id && workers.some((s) => terminals.arctri(s.sessionId)?.session === pending.id)) opening.delete(p.id);
      else if (Date.now() - pending.at < (opts.openMs ?? 90_000)) return true;
      else failOpening(p, "แท็บใหม่ไม่มารายงานตัว");
      return false;
    }
    if ((openFailed.get(p.id) ?? 0) > Date.now() || workers.length >= max) return false;
    // ตัวที่กำลังทักทายหรือรอตัวรอต่อกลับมา กำลังจะว่าง ไม่ต้องเปิดเพิ่ม
    if (workers.some((s) => s.accepts && (terminals.greeting(s.sessionId)
      || !(s.working || delivering.has(s.sessionId) || cliTasks(s.sessionId, "running").length)))) return false;
    const callers = sessions.flatMap((s) => {
      const tab = terminals.arctri(s.sessionId);
      return tab && !opened.has(tab.session) ? [tab] : [];
    });
    if (!callers.length) return false;
    const state: { at: number; id?: string } = { at: Date.now() };
    opening.set(p.id, state);
    arctri.open(callers, p.path).then((id) => {
      if (shutdown) return;
      store.addOpenedTab(id);
      opened.set(id, Date.now());
      state.id = id;
    }).catch((e) => { if (!shutdown && opening.get(p.id) === state) failOpening(p, e.message); });
    return true;
  }

  /** งานของทีม AI ไปให้ claude ใน terminal ที่ว่าง แบบ tabs ไปเฉพาะแท็บคนงาน แบบอื่นรับเฉพาะงานใหม่ */
  function route(t: store.Task): string | undefined {
    if (!t.auto || t.background) return;
    if (!tabs() && (t.interview || t.place !== "worktree" || t.wait || t.followup || Object.keys(t.sessions).length || t.steps?.length)) return;
    const p = store.project(t.projectId)!;
    // โฟลเดอร์จริงแก้ได้ทีละงาน
    if (t.place === "folder" && store.tasks(p).some((o) => o.status === "running" && o.place === "folder" && !o.adopted)) return;
    return terminals.view().filter((s) => s.kind === "interactive" && s.cwd && (store.repoRoot(s.cwd) ?? s.cwd) === p.path && s.accepts && terminals.ready(s.sessionId)
      && (!tabs() || s.worker) && !delivering.has(s.sessionId) && !cliTasks(s.sessionId, "running").length)
      .sort((a, b) => Number(b.worker) - Number(a.worker))[0]?.sessionId;
  }

  const keyed = (p: store.Project) => store.tasks(p).map((t) => ({ ...t, key: store.taskKey(p, t) }));

  /** เตรียม worktree และบอกงานนี้ว่าการ์ดอื่นแก้อะไรอยู่ */
  async function prepare(p: store.Project, t: store.Task) {
    const ws = await (opts.deps?.prepare ?? git.prepare)(p, t);
    const nearby = await sync.nearby(t, keyed(p).filter((o) => o.status === "running" || o.status === "pr"));
    t.nearby = nearby;
    store.updateTask(t.id, { nearby });
    return ws;
  }

  function start(task: store.Task, project: store.Project) {
    const l: Live = { fresh: [], history: [], summarizing: false } as any;
    l.run = new (task.auto ? Flow : Run)(task, project, {
      ...opts.deps,
      prepare,
      emit: (type, data: any) => {
        if (type === "event") { l.fresh.push(data); l.history = [...l.history, data].slice(-60); }
        emit(type, data);
        if (type === "question") notify(`รอคุณตอบ: ${data.task}`);
      },
    });
    live.set(task.id, l);
    Object.assign(task, store.updateTask(task.id, { startNow: false, manual: false, awaiting: undefined }));
    l.finished = l.run.start().finally(() => {
      if (l.run.task.status === "escalated") notify(`ต้องให้คนดู: ${task.title}`);
      else if (["done", "pr"].includes(l.run.task.status)) notify(`เสร็จแล้ว: ${task.title}`);
      // เอาออกก่อนสรุป ข้อความที่ส่งตอนนี้ต้องเปิดรอบใหม่ ไม่ใช่ไปถึง agent ที่ปิดแล้ว
      live.delete(task.id);
      changed();
    });
    l.finished.then(() => refreshSummary(l));
    changed();
  }

  /** ความสำคัญก่อน แล้วตามลำดับในคอลัมน์ */
  const queueOrder = (a: store.Task, b: store.Task) =>
    store.priority(a.priority) - store.priority(b.priority) || (a.order ?? a.createdAt) - (b.order ?? b.createdAt);

  /** โปรเจกต์ที่ว่างให้ AI หยิบการ์ดบนสุดของ Backlog ทีละใบ */
  function pick() {
    const delay = opts.pickDelayMs ?? 60_000;
    for (const p of store.projects()) {
      if (p.autoPick === false) continue;
      const list = store.tasks(p);
      if (list.some((t) => ((t.status === "queued" && !t.wait) || t.status === "running") && !t.adopted)) continue;
      const closed = new Set(list.filter((t) => batch.satisfied(p, t)).map((t) => t.id));
      const next = list
        .filter((t) => t.status === "backlog" && !t.hold && !t.session && (t.blockedBy ?? []).every((b) => closed.has(b))
          && Date.now() - (t.backlogAt ?? t.createdAt) >= delay)
        .sort(queueOrder)[0];
      if (!next) continue;
      store.updateTask(next.id, { status: "queued", ...resumption(next) });
      changed();
    }
  }

  /** การ์ดที่ติดตอนไม่มีคนเฝ้า: สั่งให้ตัดสินใจเองแล้วลองใหม่ ครบแล้วปล่อยไว้ให้คน */
  function retry() {
    if (!store.config().unattended) return;
    for (const t of store.allTasks()) {
      if (t.status !== "escalated" || t.adopted || t.manual || live.has(t.id) || updating.has(t.id) || settling.has(t.id)) continue;
      if ((t.retries ?? 0) >= MAX_RETRIES || exhausted(t)) continue;
      const reason = (t.reason ?? "ไม่ทราบสาเหตุ").replace(/\s+/g, " ").slice(0, 300);
      const text = `${RETRY}\n\n# ที่ติดอยู่\n${t.reason ?? reason}`;
      const gone = !!t.session && !terminals.view().some((s) => s.sessionId === t.session);
      const lead = t.session ? "cli" : t.auto ? "advisor" : t.team.members.find((m) => m.lead)!.id;
      store.updateTask(t.id, {
        ...(gone ? background(t, text) : { followup: { member: lead, text } }),
        status: "queued", retries: (t.retries ?? 0) + 1, decided: [...(t.decided ?? []), reason],
        round: 0, reason: undefined, awaiting: undefined, handoff: undefined, hold: false,
      });
      changed();
    }
  }

  /** กันเครื่องหลับเองระหว่างมีงาน ปิดฝาเครื่องยังหลับอยู่ */
  let awake: ReturnType<typeof Bun.spawn> | undefined;
  function stayAwake(busy: boolean) {
    if (opts.deps || process.platform !== "darwin") return;
    const want = busy && store.config().unattended;
    if (want && !awake) awake = Bun.spawn(["caffeinate", "-i", "-w", String(process.pid)], { stdout: "ignore", stderr: "ignore" });
    else if (!want && awake) { awake.kill(); awake = undefined; }
  }

  const disk = diskWatch(notify);
  function tick() {
    disk();
    retry();
    for (const p of store.projects()) if (store.batching(p)) void collect(p).catch((e) => console.error(`รวมงานของ ${p.name} ไม่สำเร็จ: ${e.message}`));
    pick();
    const max = store.config().maxTasks;
    const all = store.allTasks();
    const finished = new Set(store.projects().flatMap((p) => store.tasks(p).filter((t) => batch.satisfied(p, t)).map((t) => t.id)));
    const ready = all.filter((t) => t.status === "queued" && !(t.waitUntil! > Date.now()) && (t.blockedBy ?? []).every((b) => finished.has(b)));
    stayAwake(live.size > 0 || ready.length > 0 || all.some((t) => t.status === "running" || (t.status === "queued" && !!t.waitUntil)));
    const open = new Set(terminals.view().map((s) => s.sessionId));
    // การ์ดที่กำลังรวม branch หลักอยู่ รอให้จบก่อนใช้ worktree
    for (const t of ready.filter((t) => t.session && !updating.has(t.id)).sort(queueOrder)) {
      // terminal ที่เลือกให้ปิดไปแล้ว หรือไปทำอย่างอื่นก่อนได้รับงาน ปล่อยให้เลือกใหม่
      const sid = t.session!;
      if (t.wait && !open.has(sid)) {
        // server ที่เพิ่งเปิดยังไม่รู้ว่า terminal ไหนเปิดอยู่
        if (!terminals.loaded) continue;
        store.updateTask(t.id, background(t));
        changed();
      } else if (t.goal && !open.has(sid) && terminals.loaded) store.updateTask(t.id, unassigned(t));
      else if (!t.wait && t.routed && (!open.has(sid) || (!t.followup && !delivering.has(sid) && !terminals.ready(sid)))) store.updateTask(t.id, unassigned(t));
      else deliver(t);
    }
    for (let task of ready.filter((t) => !t.session).sort(queueOrder)) {
      if (live.has(task.id) || updating.has(task.id)) continue;
      const sid = route(task);
      if (sid) {
        deliver(store.updateTask(task.id, { session: sid, routed: true }));
        continue;
      }
      if (openingTab(task)) continue;
      if (forTabs(task)) continue;
      if (live.size >= max && !task.startNow) continue;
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

  const updating = new Set<string>();
  const prs = new Map<string, sync.PrInfo>();

  /** ส่งงานแก้ PR เข้าคิวเดิม terminal ที่ปิดไปแล้วเปลี่ยนเป็นทีมเบื้องหลัง */
  function requestFix(t: store.Task, out: Extract<sync.Outcome, { kind: "fix" }>) {
    const gone = !!t.session && !terminals.view().some((s) => s.sessionId === t.session);
    const moved: Partial<store.Task> = gone ? background(t, out.text)
      : { followup: { member: t.session ? "cli" : t.team.members.find((m) => m.lead)!.id, text: out.text } };
    store.updateTask(t.id, {
      ...moved, status: "queued", ws: out.ws, syncedBase: out.base, syncing: true, round: 0,
      reason: undefined, awaiting: undefined, hold: false,
    });
  }

  const collecting = new Set<string>();
  /** รวมการ์ดที่รออยู่เข้า branch รวมทีละใบ แล้วเปิดหรืออัปเดต PR เดียวทันที */
  async function collect(p: store.Project) {
    if (collecting.has(p.id)) return;
    collecting.add(p.id);
    try {
      for (const t of keyed(p).filter(batch.pending)) {
        if (live.has(t.id) || updating.has(t.id)) continue;
        const still = () => { const now = store.findTask(t.id); return !!now && batch.pending(now) && !live.has(t.id); };
        updating.add(t.id);
        try {
          const out = await batch.integrate(p, store.findTask(t.id)!, still);
          if (!still() || out.kind === "same") continue;
          if (out.kind === "batched") {
            const round = store.project(p.id)!.batch!;
            store.updateTask(t.id, { status: "pr", ws: out.ws, syncing: false, reason: undefined, batchFixes: undefined, batched: { id: round.id, commit: out.commit } });
            store.setBatch(p.id, { ...round, error: undefined });
          } else if (out.kind === "fix" && (t.batchFixes ?? 0) < 3) {
            store.updateTask(t.id, { batchFixes: (t.batchFixes ?? 0) + 1, handoff: undefined });
            requestFix(store.findTask(t.id)!, out);
          } else store.updateTask(t.id, { status: "escalated", handoff: undefined, reason: out.kind === "fix" ? `รวมเข้า branch รวมไม่สำเร็จหลังแก้ 3 ครั้ง\n${out.text}` : out.reason });
        } catch (e) {
          if (still()) store.updateTask(t.id, { status: "escalated", handoff: undefined, reason: `รวมเข้า branch รวมไม่สำเร็จ: ${(e as Error).message}` });
        } finally {
          updating.delete(t.id);
        }
        changed();
      }
      const round = store.project(p.id)?.batch;
      if (round && (!round.error || (round.retryAt ?? 0) <= Date.now()) && batch.joined(p, round).length && (await git.hasRemote(p.path))
        && (await git.rev(p.path, `refs/heads/${round.branch}`)) !== round.pushed) await publishBatch(p);
    } finally {
      collecting.delete(p.id);
    }
  }

  async function publishBatch(p: store.Project) {
    try {
      await batch.publish(p, opts.deps?.openBatchPr);
      const url = store.project(p.id)!.batch?.prUrl;
      if (url) notify(`PR รวมพร้อมรีวิว: ${url}`);
    } catch (e) {
      const round = store.project(p.id)!.batch;
      // เน็ตหรือ gh ล้มชั่วคราว ลองใหม่เองโดยเว้นนานขึ้น ไม่เกินครึ่งชั่วโมง
      const fails = (round?.fails ?? 0) + 1;
      if (round) store.setBatch(p.id, { ...round, error: (e as Error).message.slice(0, 500), fails, retryAt: Date.now() + Math.min(30, 2 ** (fails - 1)) * 60_000 });
    }
    changed();
  }

  /** ตามแก้ PR ที่เปิดค้างให้เข้ากับ branch หลัก ครั้งละไม่เกินหนึ่งงานแก้ต่อโปรเจกต์ */
  async function keepUp(p: store.Project) {
    const open = () => keyed(p).filter((t) => t.place === "worktree" && !!t.prUrl && !!t.ws?.branch);
    if (!open().length) return;
    const base = open()[0]!.ws!.base!;
    await git.run(p.path, ["git", "fetch", "origin", base]).catch(() => {});
    const tip = await git.run(p.path, ["git", "rev-parse", "--verify", `origin/${base}`]).catch(() => "");
    if (p.keepUp !== false && tip) {
      const info = await sync.order(p, open().filter((t) => t.status === "pr"));
      // การ์ดที่แก้ไม่สำเร็จลองใหม่เมื่อ branch หลักขยับอีก
      const due = open().filter((t) => !t.manual && !live.has(t.id)
        && (t.status === "pr" || (t.status === "escalated" && t.syncing && t.syncedBase !== tip)))
        .sort((a, b) => (info.get(a.id)?.order ?? 99) - (info.get(b.id)?.order ?? 99));
      for (const t of due) {
        const still = () => store.findTask(t.id)?.status === t.status && !live.has(t.id);
        updating.add(t.id);
        try {
          const out = await sync.update(p, t, still);
          if (out.kind === "same" || !still()) continue;
          // งานที่ต้องใช้ agent ทำทีละใบ ใบอื่นรอรอบถัดไป ส่วนใบที่รวมได้สะอาด push ได้เลย
          if (out.kind === "fix" && open().some((o) => o.syncing && !o.wait && (o.status === "queued" || o.status === "running"))) {
            if (await git.merging(out.ws.dir)) await git.run(out.ws.dir, ["git", "merge", "--abort"]);
            continue;
          }
          if (out.kind === "fix") requestFix(store.findTask(t.id)!, out);
          else store.updateTask(t.id, { status: "pr", ws: out.ws, syncedBase: out.base, syncing: false, reason: undefined });
          changed();
        } catch (e) {
          if (!still()) continue;
          store.updateTask(t.id, { status: "escalated", syncing: true, syncedBase: tip, reason: `ตาม ${base} ไม่สำเร็จ: ${(e as Error).message}` });
          changed();
        } finally {
          updating.delete(t.id);
        }
      }
    }
    const waiting = open().filter((t) => t.status === "pr");
    const info = await sync.order(p, waiting);
    const before = JSON.stringify([...prs]);
    for (const t of keyed(p)) prs.delete(t.id);
    for (const [id, v] of info) prs.set(id, v);
    if (JSON.stringify([...prs]) !== before) changed();
  }

  let sweeping = false;
  /** ย้ายงานที่ถูก merge แล้วไปเสร็จ แล้วตามแก้ PR ที่เหลือ */
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      // server ที่เพิ่งเปิดไม่เคยเห็น session ที่ปิดไปแล้ว การ์ดของมันจึงต้องเก็บตรงนี้
      const orphans = () => store.allTasks().filter((t) => t.adopted && t.status === "running");
      if (orphans().length) {
        await terminals.refresh();
        const open = new Set(terminals.view().map((s) => s.sessionId));
        for (const t of orphans()) if (!open.has(t.session!)) finishAdopted(t, "", GONE);
      }
      const waiting = (t: store.Task) => !t.batched && !batch.pending(t) && (t.status === "pr" || t.status === "done" || (t.status === "escalated" && !!t.prUrl));
      for (const t of store.allTasks().filter((t) => waiting(t) && t.place === "worktree" && !t.manual)) {
        const project = store.project(t.projectId);
        if (!project || live.has(t.id)) continue;
        const state = await (opts.deps?.merged ?? git.merged)(project, t).catch(() => "open" as const);
        // ระหว่างรอ gh ผู้ใช้อาจสั่งงานต่อไปแล้ว
        if (state === "open" || store.findTask(t.id)?.status !== t.status) continue;
        store.updateTask(t.id, state === "merged" ? { status: "closed", reason: undefined, syncing: false } : { status: "stopped", reason: "PR ถูกปิดโดยไม่ merge" });
        changed();
      }
      for (const p of store.projects()) {
        const url = store.openBatch(p)?.prUrl;
        if (!url) continue;
        const state = await (opts.deps?.merged ?? git.merged)(p, { prUrl: url } as store.Task).catch(() => "open" as const);
        if (state !== "open") { await batch.close(p, state); changed(); }
      }
      for (const p of store.projects()) await keepUp(p).catch((e) => console.error(`ตาม PR ของ ${p.name} ไม่สำเร็จ: ${e.message}`));
      tick();
    } finally {
      sweeping = false;
    }
  }

  const timers = [
    setInterval(tick, 1000),
    setInterval(() => live.forEach(refreshSummary), 30_000),
    // งานที่ส่งเข้า terminal ต้องตามสถานะแม้ไม่มีใครเปิดหน้าเว็บ และมีงานรอหรือกำลังทำ ต้องรู้ว่า terminal ไหนว่างแม้ไม่มีใครเปิดหน้าเว็บ
    setInterval(() => (clients.size || store.allTasks().some((t) => ["queued", "running", "backlog"].includes(t.status))) && terminals.refresh(), 3000),
    setInterval(sweep, opts.sweepMs ?? 60_000),
  ];

  const state = () => {
    const sessions = terminals.view();
    const projects = store.projects();
    return {
    projects: projects.map((p) => {
      const mine = sessions.filter((s) => (p.git === false ? s.cwd === p.path || s.cwd.startsWith(`${p.path}/`) : store.repoRoot(s.cwd) === p.path));
      return { ...p, batching: store.batching(p), keepUp: p.keepUp !== false, autoPick: p.autoPick !== false, sessions: mine.length, busy: mine.some((s) => s.status === "busy") };
    }),
    settings: { teamSize: store.teamSize(), permissionModel: store.config().permissionModel, run: store.config().run, allowAll: store.config().allowAll, unattended: store.config().unattended },
    teams: teams.teams(),
    roles: teams.ROLES,
    tasks: projects.flatMap((p) => keyed(p).map((t) => ({
      ...t, pr: t.status === "pr" && !t.batched ? prs.get(t.id) : undefined, satisfied: batch.satisfied(p, t), pending: batch.pending(t),
      batchPr: t.batched && t.batched.id === p.batch?.id ? p.batch?.prUrl : undefined,
    }))).sort(queueOrder),
    running: Object.fromEntries([...live].map(([id, l]) => [id, { agents: l.run.states(), questions: l.run.questions, now: l.run.doing() }])),
    terminals: {
      sessions: sessions.map((s) => {
        const root = s.cwd ? store.repoRoot(s.cwd) : null;
        return { ...s, projectId: projects.find((p) => p.path === (root ?? s.cwd))?.id };
      }),
      questions: terminals.questions,
    },
    };
  };

  /** งานที่เคยเริ่มแล้วทำต่อจากเดิม ไม่เริ่มใหม่ */
  function resumption(t: store.Task): Partial<store.Task> {
    // การ์ดที่รอการ์ดอื่น tick เป็นคนดูว่า terminal ปิดไปแล้วหรือยัง
    if (t.routed && !t.wait && !terminals.view().some((s) => s.sessionId === t.session)) return unassigned(t);
    if (t.session || t.followup || !(Object.keys(t.sessions).length || t.steps?.length)) return {};
    return { followup: { member: t.team.members.find((m) => m.lead)!.id, text: CONTINUE, resume: true } };
  }

  /** หยุดงานที่กำลังทำ แล้วรอจนจบจริงก่อนเปลี่ยนสถานะ */
  async function halt(task: store.Task) {
    const l = live.get(task.id);
    if (l) {
      l.run.stop();
      await l.finished;
    } else if (task.session && task.status === "running") stopTerminal(task.session);
  }

  const column = (s: store.Status) => (s === "escalated" ? "stopped" : s === "pr" ? "done" : s);

  async function move(task: store.Task, to: store.Status, before: unknown): Promise<Response> {
    const p = store.project(task.projectId)!;
    // claude ใน terminal กำลังทำอยู่แล้ว ลากกลับเข้าคิวไม่ต้องหยุดแล้วส่งซ้ำ
    const same = column(task.status) === to || (!!task.session && task.status === "running" && to === "queued");
    if (to === "running" && !same) {
      const closed = new Set(store.tasks(p).filter((t) => batch.satisfied(p, t)).map((t) => t.id));
      const waiting = (task.blockedBy ?? []).filter((b) => !closed.has(b)).map((b) => store.tasks(p).find((t) => t.id === b)).filter(Boolean);
      if (waiting.length) return json({ error: `ต้องรอ ${waiting.map((t) => store.taskKey(p, t!)).join(", ")} เสร็จก่อน` }, 409);
    }
    const starting = !same && (to === "queued" || to === "running");
    // คนสั่งทำใหม่เอง นับรอบใหม่ ไม่อย่างนั้นการ์ดที่ครบรอบแล้วหยุดทันที
    const restart = starting && task.status !== "queued" && task.status !== "running";
    if (starting && task.status !== "running") {
      if (["done", "pr", "closed", "escalated"].includes(task.status)) {
        // ทำต่อจากงานที่จบหรือถามค้างไว้ ต้องมีคำสั่งจากคน
        const merged = task.status === "closed" && task.place === "worktree"
          && (await (opts.deps?.merged ?? git.merged)(p, task).catch(() => "open" as const)) === "merged";
        return json({ needsText: true, merged });
      }
    }
    if (!same) {
      if (to !== "running") await halt(task);
      task = store.findTask(task.id)!;
      if (to === "done" && task.place === "worktree" && task.ws?.branch && existsSync(task.ws.dir)) await git.commit(task.ws, task.title, task.title);
    }
    const list = store.tasks(p).filter((t) => column(t.status) === (to === "running" ? "queued" : to) && t.id !== task.id).sort(queueOrder);
    const at = list.findIndex((t) => t.id === before);
    list.splice(at < 0 ? list.length : at, 0, task);
    if (!same) {
      const patch: Partial<store.Task> = { status: to === "running" ? "queued" : to === "done" && task.prUrl ? "pr" : to, reason: undefined, waitUntil: undefined, hold: false, startNow: false, awaiting: undefined };
      if (starting) Object.assign(patch, resumption(task), { startNow: to === "running", manual: false });
      else patch.manual = true;
      if (restart) patch.loops = undefined;
      if (to === "backlog") Object.assign(patch, { hold: true, backlogAt: Date.now() }, task.routed ? unassigned(task) : {});
      if (to === "stopped") patch.reason = "ผู้ใช้ย้ายมารอ";
      if (to === "done") patch.reason = "ย้ายมารีวิวเอง";
      if (to === "closed") patch.followup = undefined;
      store.updateTask(task.id, patch);
    } else if (to === "queued" && task.status === "running") return ok();
    // ลากไปวางก่อนงานที่สำคัญกว่าหรือน้อยกว่า ให้ใช้ความสำคัญเดียวกับงานนั้น
    if (at >= 0 && (to === "backlog" || to === "queued")) store.updateTask(task.id, { priority: store.priority(list[at + 1]!.priority) });
    list.forEach((t, i) => store.updateTask(t.id, { order: i }));
    tick();
    return ok();
  }

  const json = (v: unknown, status = 200) => Response.json(v as any, { status });
  const ok = () => { changed(); return json({ ok: true }); };

  async function api(path: string, body: any, signal: AbortSignal): Promise<Response> {
    if (path === "/api/hook") {
      // บัญชีอื่นไม่เกี่ยวกับบอร์ด ตอบว่างเพื่อให้ terminal ทำงานต่อตามปกติ
      if (!store.ownAccount(String(body.config_dir ?? ""))) return json({ output: null });
      if (typeof body.config_dir === "string") store.rememberConfigDir(body.config_dir);
      return json({ output: await terminals.hook({ ...body, arctri: arctri.valid(body.arctri) }, signal, clients.size > 0) });
    }
    if (path === "/api/wake") {
      if (!store.ownAccount(String(body.config_dir ?? ""))) return json({ message: null, done: true });
      if (typeof body.config_dir === "string") store.rememberConfigDir(body.config_dir);
      const sid = String(body.session_id ?? "");
      if (!sid) return json({ message: null, done: true });
      return json(await terminals.wake(sid, String(body.cwd ?? ""), signal, opts.wakeHoldMs ?? 240_000, body.hook_event_name,
        { orchestrates: body.orchestrates, worker: body.worker, arctri: arctri.valid(body.arctri) }));
    }
    if (path === "/api/term/answer")
      return terminals.answer(String(body.id), body) ? json({ ok: true }) : json({ error: "คำถามนี้ปิดแล้ว" }, 404);
    if (path === "/api/teams") { const t = teams.saveTeam(body); changed(); return json(t); }
    if (path === "/api/teams/delete") { teams.deleteTeam(String(body.id)); return ok(); }
    if (path === "/api/tasks") {
      // skill /stili:add ใน terminal ส่ง path ของโฟลเดอร์มาแทน id
      const root = typeof body.path === "string" ? store.repoRoot(body.path) ?? body.path : null;
      const p = root ? store.addProject(root) : store.project(body.projectId);
      const auto = !body.teamId;
      const team = auto ? teams.autoTeam() : teams.team(String(body.teamId));
      if (!p || !team) return json({ error: "ไม่พบโปรเจกต์หรือทีม" }, 404);
      const t = store.addTask(p, {
        title: String(body.title ?? ""), body: String(body.body ?? ""), source: root ? "cli" : "web", team, auto, backlog: !!body.backlog,
        openedBy: root ? { kind: "terminal" } : undefined,
      });
      tick();
      changed();
      return json({ ...t, key: store.taskKey(p, t) });
    }
    if (path === "/api/answer") {
      for (const l of live.values()) if (l.run.answer(String(body.id), body)) return json({ ok: true });
      return json({ error: "คำถามนี้ปิดแล้ว" }, 404);
    }

    const task = store.findTask(String(body.taskId ?? ""));
    if (!task) return json({ error: "ไม่พบงาน" }, 404);
    const run = live.get(task.id)?.run;
    if (path === "/api/tasks/move") {
      const to = String(body.to) as store.Status;
      if (!["backlog", "queued", "running", "stopped", "done", "closed"].includes(to)) return json({ error: "ไม่มีคอลัมน์นั้น" }, 400);
      if (to === "queued" || to === "running") store.updateTask(task.id, { retries: undefined });
      return move(store.findTask(task.id)!, to, body.before);
    }
    if (path === "/api/stop") {
      if (run) run.stop();
      else if (task.status === "queued" || (task.session && task.status === "running")) {
        await halt(task);
        if (store.findTask(task.id)!.status !== "stopped")
          store.updateTask(task.id, { status: "stopped", reason: "ผู้ใช้สั่งหยุด", waitUntil: undefined, followup: undefined, startNow: false });
      }
      return ok();
    }
    if (path === "/api/say") {
      const typed = String(body.text ?? "").trim().slice(0, 20_000);
      if (!typed) return json({ error: "ข้อความว่าง" }, 400);
      const lead = task.session ? "cli" : task.auto ? "advisor" : task.team.members.find((m) => m.lead)!.id;
      // ผู้ตรวจเป้าหมายต้องเห็นสิ่งที่สั่งเพิ่มด้วย
      const asked = [...(task.asked ?? []), typed].slice(-5);
      if (run) {
        run.say(task.team.members.find((m) => m.lead)!.id, typed);
        store.updateTask(task.id, { asked });
      } else if (task.session && task.status === "running") {
        terminals.say(task.session, typed);
        store.updateTask(task.id, { asked, ...(task.adopted ? { body: `${task.body}\n\n${typed}` } : {}) });
      }
      else if (task.status === "queued" || task.status === "backlog") return json({ error: "งานยังไม่เริ่ม" }, 409);
      else if (task.status === "closed") return json({ error: "งานปิดแล้ว สร้างงานใหม่" }, 409);
      else {
        // งานจบแล้ว: เปิดต่อด้วย session เดิม
        store.updateTask(task.id, { status: "queued", ...(task.adopted ? { body: `${task.body}\n\n${typed}` } : {}), followup: { member: lead, text: typed }, asked, loops: undefined, retries: undefined, manual: false, hold: false, awaiting: undefined });
        tick();
      }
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
        // content-type นี้ เว็บอื่นส่งข้าม origin โดยไม่ preflight ไม่ได้
        if ((origin && origin !== `http://${host}`) || !req.headers.get("content-type")?.startsWith("application/json"))
          return json({ error: "forbidden" }, 403);
        try { return await api(url.pathname, await req.json(), req.signal); } catch (e) { return json({ error: (e as Error).message }, 400); }
      }
      if (url.pathname === "/api/state") return json(state());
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
    stop() { shutdown = true; awake?.kill(); timers.forEach(clearInterval); live.forEach((l) => l.run.stop(SHUTDOWN)); server.stop(true); },
  };
}

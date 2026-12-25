// งานที่ AI จัดทีมเอง: Advisor แบ่งงาน → worker ทำใน worktree ของตัวเอง → ตรวจ → รวม → PR
import { existsSync } from "node:fs";
import { openFound } from "./cards";
import { decisions, settleCard } from "./batch";
import * as git from "./git";
import { blockedCommand } from "./guard";
import { goalBrief, judge, looping, unplanned } from "./loop";
import { RateLimited } from "./agent";
import { advisorSystem, reviewStep, stepBrief } from "./prompts";
import * as store from "./store";
import { CONTINUE, Run, type Work } from "./runner";
import type { Step } from "./store";
import { worker, type Member } from "./teams";
import { decide, rejoin } from "./waiting";
import { parseReview, parseVerdict, type Found, type Verdict } from "./verdict";

const MAX_TURNS = 10;
const NOTHING = "ไม่มีอะไรต้อง merge อ่านคำตอบแล้วกดปิดงาน";
type Assign = Extract<Verdict, { action: "assign" }>;
type Done = Extract<Verdict, { action: "done" }>;
type Wait = Extract<Verdict, { action: "wait" }>;

export class Flow extends Run {
  private locks = new Map<string, Promise<unknown>>();
  private reviewDir: string | null = null;
  private integrationFailures = 0;

  /** ให้สิ่งที่ใช้ร่วมกัน (git, ผู้ตรวจ, Advisor) ทำทีละอย่าง */
  private lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(key) ?? Promise.resolve()).then(fn);
    this.locks.set(key, next.catch(() => {}));
    return next;
  }

  private get steps(): Step[] { return this.task.steps ?? []; }
  private step(id: string): Step { return this.steps.find((s) => s.id === id)!; }
  private setStep(id: string, patch: Partial<Step>) {
    this.update({ steps: this.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)) });
  }

  protected override dirOf(id: string): string {
    if (id === "reviewer" && this.reviewDir) return this.reviewDir;
    return this.task.steps?.find((s) => s.id === id)?.ws?.dir ?? this.ws!.dir;
  }
  protected override systemOf(m: Member): string {
    return m.lead ? advisorSystem(m, this.task.place, store.teamSize()) : super.systemOf(m);
  }

  override say(id: string, text: string) {
    // worker ที่จบแล้วถูกปิด และ worktree ถูกลบ ส่งให้ Advisor แทน
    super.say(this.task.steps?.find((s) => s.id === id)?.status === "done" ? this.lead.id : id, text);
  }

  private drop(id: string) {
    this.agents.get(id)?.kill();
    this.agents.delete(id);
    const { [id]: _, ...sessions } = this.task.sessions;
    this.update({ sessions });
  }

  protected override async work({ first, said, resumed }: Work): Promise<void> {
    let prompt: string | null = first;
    if (said && !resumed && this.steps.length) {
      // ผู้ใช้สั่งเพิ่ม: งานย่อยที่ค้างให้ Advisor แบ่งใหม่
      const left = this.steps.filter((s) => s.status !== "done");
      for (const s of left) this.drop(s.id);
      const ids = new Set(left.map((s) => s.id));
      this.update({ steps: this.steps.filter((s) => !ids.has(s.id)), team: { ...this.task.team, members: this.members.filter((m) => !ids.has(m.id)) } });
      if (left.length) prompt = `${first}\n\n(งานย่อยที่ยังไม่เสร็จถูกยกเลิก: ${left.map((s) => s.title).join(", ")})`;
    } else if (resumed && this.steps.length) {
      prompt = unplanned(this.task);
      this.update({ steps: this.steps.map((s) => (s.status === "done" ? s : { ...s, status: "todo" as const })) });
    }

    let bad = 0;
    // รอบที่ทำจนถึงเป้าได้เพดานเพิ่ม ไม่ให้ถูกตัดก่อน
    const limit = () => MAX_TURNS + 3 * (this.task.loops?.length ?? 0);
    for (let turn = 0; turn < limit(); turn++) {
      if (prompt !== null) {
        const v = parseVerdict(await this.turn(this.lead.id, prompt));
        this.canAsk = false;
        prompt = null;
        if (v?.action === "escalate") return this.finish("escalated", { reason: v.reason });
        if (v?.action === "needs_info")
          return this.finish("escalated", { reason: `ต้องการข้อมูลเพิ่ม (ตอบในช่องข้อความ)\n${v.questions.map((q) => `- ${q}`).join("\n")}` });
        if (v?.action === "wait") {
          prompt = await this.hold(v);
          if (prompt === null) return;
          continue;
        }
        if (v && this.task.waitErrors) this.update({ waitErrors: undefined });
        if (v?.action === "done") {
          prompt = await this.close(v);
          if (prompt === null) return;
          continue;
        }
        if (v?.action !== "assign") {
          if (++bad > 2) return this.finish("escalated", { reason: "Orchestrator ตอบผิดรูปแบบ" });
          prompt = "อ่านคำสั่งไม่ได้ จบคำตอบด้วยบล็อก ```json แบบ assign, needs_info, wait, done หรือ escalate (assign ต้องมีไม่เกิน 8 งาน และห้ามรอกันเป็นวง, wait ต้องมีรหัสการ์ดใน for และ reason)";
          continue;
        }
        await this.assign(v);
      }
      const failed = await this.execute();
      if (failed) return this.finish("escalated", { reason: failed });
      prompt = `งานย่อยเสร็จและรวมแล้ว:\n${this.steps.map((s) => `## ${s.title}\n${s.report ?? ""}`).join("\n")}\n\nตรวจภาพรวม แล้วตอบ done หรือ assign งานเพิ่ม`;
    }
    this.finish("escalated", { reason: `เกิน ${limit()} รอบของ Orchestrator โดยยังไม่จบ` });
  }

  /** Orchestrator ขอรอการ์ดอื่น คืน prompt ถ้าทำต่อได้เลยหรือขอผิด หรือ null ถ้าพักหรือจบแล้ว */
  private async hold(v: Wait): Promise<string | null> {
    await this.idle();
    // ผู้ใช้อาจแก้การ์ดระหว่างทำ จึงตัดสินจากค่าล่าสุด
    const d = decide(this.project, store.findTask(this.task.id)!, v);
    if (d.kind === "escalate") {
      this.finish("escalated", { ...d.patch, reason: d.reason });
      return null;
    }
    this.update(d.patch);
    if (d.kind === "retry") return d.text;
    if (d.kind === "wait") {
      this.note(`รอ ${d.wait.for.join(", ")} ก่อนทำต่อ: ${v.reason}`);
      return null;
    }
    const r = await this.lock("git", () => rejoin(this.project, { wait: d.wait, waited: d.patch.waited }, this.ws!));
    this.ws = r.ws;
    this.update({ ws: r.ws });
    return r.text;
  }

  private openFound(found?: Found[]) {
    const opened = openFound(this.project, this.task, found);
    if (opened.length) this.note(`เปิดการ์ดเพิ่มจากที่เจอ: ${opened.join(", ")}`);
  }

  /** สร้าง worker หนึ่งตัวต่องานย่อย */
  private async assign(v: Assign) {
    const start = this.members.filter((m) => /^w\d+$/.test(m.id)).length;
    const ids = new Map(v.tasks.map((t, i) => [t.id, `w${start + i + 1}`]));
    // ระหว่างแก้ conflict ของ PR ต้องทำในโฟลเดอร์ที่ merge ค้างอยู่
    const isolated = this.task.place === "worktree" && v.tasks.length > 1 && !this.task.syncing;
    const model = store.config().workerModel;
    const added = v.tasks.map((t) => worker(ids.get(t.id)!, `${ids.get(t.id)} ${t.role}`, t.role, model));
    this.update({
      team: { ...this.task.team, members: [...this.members, ...added] },
      steps: [...this.steps, ...v.tasks.map((t): Step => ({
        id: ids.get(t.id)!, title: t.title, accept: t.accept, instructions: t.instructions,
        after: t.after.map((a) => ids.get(a)!), status: "todo", attempts: 0, isolated,
      }))],
      checks: v.checks.length ? v.checks : this.task.checks ?? [],
      setup: v.setup || this.task.setup,
    });
    this.note(`แบ่งงาน ${v.tasks.length} ชิ้น (${model}): ${v.tasks.map((t) => t.title).join(", ")}`);
    await this.setup(this.ws!.dir);
    if (isolated && !this.task.baseline) {
      const baseline: string[] = [];
      for (const c of this.allowed()) if (!(await this.runCheck(c)).ok) baseline.push(c);
      this.update({ baseline });
    }
  }

  private allowed(): string[] {
    return (this.task.checks ?? []).filter((c) => {
      const why = blockedCommand(c, { root: this.ws!.dir, place: this.task.place });
      if (why) this.note(`ข้ามคำสั่งตรวจ ${c}: ${why}`);
      return !why;
    });
  }

  private async setup(dir: string) {
    const command = this.task.setup;
    if (!command || this.task.place !== "worktree") return;
    const why = blockedCommand(command, { root: dir, place: this.task.place });
    if (why) return this.note(`ข้ามคำสั่งติดตั้ง ${command}: ${why}`);
    const r = await this.runCheck(command, dir);
    if (!r.ok) this.note(`คำสั่งติดตั้ง ${command} ไม่สำเร็จ:\n${r.output.slice(-500)}`);
  }

  /** ทำงานย่อยที่พร้อมไปพร้อมกัน คืนเหตุผลถ้าต้องให้คนดู */
  private async execute(): Promise<string | null> {
    const running = new Map<string, Promise<void>>();
    let error: unknown;
    for (;;) {
      const failed = this.steps.find((s) => s.status === "failed");
      const ready = this.steps.filter((s) => s.status === "todo" && !running.has(s.id) && s.after.every((a) => this.step(a).status === "done"));
      if (!error && !failed && !this.stopped)
        for (const s of ready) {
          // อ่านทุกครั้ง ปรับจำนวนลูกทีมระหว่างทำมีผลกับงานย่อยถัดไป
          const limit = this.task.place === "folder" ? 1 : store.teamSize();
          if (running.size >= limit) break;
          const used = new Set([...running.keys()].map((id) => this.step(id).slot));
          let slot = 1;
          while (used.has(slot)) slot++;
          this.setStep(s.id, { slot });
          running.set(s.id, this.runStep(s.id).catch((e) => { error ??= e; }).finally(() => running.delete(s.id)));
        }
      if (!running.size) break;
      await Promise.race(running.values());
    }
    if (error) throw error;
    if (this.stopped) throw new Error(this.stopped);
    const failed = this.steps.find((s) => s.status === "failed");
    return failed ? `งานย่อย "${failed.title}" ทำ ${failed.attempts} ครั้งแล้วยังไม่ผ่าน\n${(failed.report ?? "").slice(0, 600)}` : null;
  }

  private async runStep(id: string): Promise<void> {
    this.setStep(id, { status: "doing" });
    let step = this.step(id);
    if (step.isolated && !(step.ws && existsSync(step.ws.dir))) {
      this.drop(id);
      const ws = await this.lock("git", async () => {
        await git.commit(this.ws!, this.task.title, this.task.title);
        return git.prepareStep(this.project, this.task, this.ws!, id);
      });
      this.setStep(id, { ws });
      await this.setup(ws.dir);
      step = this.step(id);
    }
    let prompt = this.task.sessions[id] ? CONTINUE : stepBrief(this.task, step);
    for (;;) {
      let failure: string | null;
      let report = "";
      try {
        report = await this.turn(id, prompt);
        failure = await this.check(this.dirOf(id), step.title, step.accept, report, step.isolated ? this.task.baseline ?? [] : []);
        failure ??= await this.merge(id);
      } catch (e) {
        if (this.stopped || e instanceof RateLimited) throw e;
        this.drop(id);
        failure = `ทำงานล้มเหลว: ${(e as Error).message}`;
      }
      if (!failure) return this.setStep(id, { status: "done", report: report.slice(0, 1500), ws: undefined });
      const attempts = this.step(id).attempts + 1;
      this.setStep(id, { attempts });
      this.log({ role: id, kind: "output", text: `ไม่ผ่านครั้งที่ ${attempts}: ${failure.slice(0, 1000)}` });
      if (attempts >= this.task.team.maxRounds) return this.setStep(id, { status: "failed", report: failure });
      const advice = attempts < 2 ? "" : await this.lock("advisor", () => this.turn(this.lead.id,
        `งานย่อย "${step.title}" ไม่ผ่าน ${attempts} ครั้ง\nผลล่าสุด:\n${failure}\n\nแนะนำคนทำว่าควรแก้อย่างไร ตอบเป็นข้อความธรรมดา ไม่ต้องมี json`));
      prompt = `${this.task.sessions[id] ? "" : `${stepBrief(this.task, step)}\n\n`}${failure}\n\nแก้ให้ผ่าน${advice ? `\n\nคำแนะนำจาก Orchestrator:\n${advice}` : ""}`;
    }
  }

  /** รันคำสั่งตรวจ แล้วให้ผู้ตรวจยืนยัน คืนข้อความถ้าไม่ผ่าน */
  private async check(dir: string, title: string, accept: string, report: string, skip: string[]): Promise<string | null> {
    for (const command of this.allowed().filter((c) => !skip.includes(c))) {
      const r = await this.runCheck(command, dir);
      this.note(`ตรวจ${title ? ` (${title})` : ""}: ${command} → ${r.ok ? "ผ่าน" : "ไม่ผ่าน"}`);
      if (!r.ok) return `คำสั่งตรวจ \`${command}\` ไม่ผ่าน:\n${r.output}`;
      this.addResult(`\`${command}\` ผ่าน (${title})`);
    }
    return this.lock("review", async () => {
      // ผู้ตรวจเริ่มใหม่ทุกครั้ง ไม่เอาความเห็นรอบก่อนมาด้วย
      this.drop("reviewer");
      this.reviewDir = dir;
      const verdict = parseReview(await this.turn("reviewer", reviewStep(this.task, title, accept, report)))
        ?? parseReview(await this.turn("reviewer", 'จบคำตอบด้วยบล็อก ```json {"pass":true|false,"reason":"..."}'));
      this.note(`Reviewer (${title}): ${verdict?.pass ? "ผ่าน" : "ไม่ผ่าน"}`);
      if (!verdict?.pass) return `Reviewer ไม่ให้ผ่าน: ${verdict?.reason || "ไม่ได้ให้ผลตรวจ"}`;
      this.addResult(`Reviewer ผ่าน "${title}": ${verdict.reason.slice(0, 300)}`);
      return null;
    });
  }

  /** ผู้ตรวจอิสระเทียบงานกับเป้าหมายของการ์ด */
  private reach(summary: string, tree: string) {
    return this.lock("review", async () => {
      // อ่านจากไฟล์ ผู้ใช้อาจสั่งเพิ่มระหว่างทำ
      const brief = goalBrief(store.findTask(this.task.id)!, summary);
      this.drop("reviewer");
      this.reviewDir = this.ws!.dir;
      const verdict = parseReview(await this.turn("reviewer", brief))
        ?? parseReview(await this.turn("reviewer", 'จบคำตอบด้วยบล็อก ```json {"pass":true|false,"reason":"..."}'));
      // รอบหน้าเทียบกับสภาพหลังตรวจ ของที่คำสั่งตรวจและผู้ตรวจทิ้งไว้จึงไม่ดูเหมือนทีมทำเพิ่ม
      const r = judge(this.project, store.findTask(this.task.id)!, verdict, tree, undefined, await git.tree(this.ws!));
      this.update({ loops: r.loops });
      const last = r.loops.at(-1)!;
      this.note(`ผู้ตรวจเป้าหมาย รอบ ${r.loops.length}: ${last.pass ? "ผ่าน" : `ยังขาด ${last.reason.slice(0, 300)}`}`);
      return r;
    });
  }

  private addResult(line: string) {
    this.update({ results: [...(this.task.results ?? []).filter((x) => x !== line), line].slice(-30) });
  }

  /** เอางานย่อยเข้า branch ของงาน คืนข้อความถ้าชนกัน */
  private merge(id: string): Promise<string | null> {
    return this.lock("git", async () => {
      const { ws, title, isolated } = this.step(id);
      if (this.task.place === "folder") return null;
      if (!isolated) {
        await git.commit(this.ws!, title, title);
        return null;
      }
      await git.commit(ws!, title, title);
      await git.commit(this.ws!, this.task.title, this.task.title);
      const clash = await git.mergeStep(this.ws!, ws!);
      if (clash) return `รวมกับงานของคนอื่นแล้วชนกัน แก้ conflict ในไฟล์เหล่านี้ให้ถูกทั้งสองฝั่ง ไม่ต้อง commit:\n${clash}`;
      this.drop(id);
      await git.removeStep(this.project, ws!);
      return null;
    });
  }

  /** Advisor บอกว่าจบ: ตรวจรวมแล้วส่งมอบ คืน prompt ถ้าต้องกลับไปแก้ หรือ null ถ้างานจบแล้ว */
  private async close(v: Done): Promise<string | null> {
    await this.idle();
    if (!this.steps.length) {
      this.note(v.summary);
      this.finish(this.task.prUrl ? "pr" : "done", this.task.prUrl ? {} : { reason: NOTHING });
      this.openFound(v.found);
      return null;
    }
    if (this.steps.some((s) => s.status !== "done")) return "ยังมีงานย่อยไม่เสร็จ assign ใหม่หรือ escalate";
    // จำก่อนรันคำสั่งตรวจรวม ไฟล์ที่คำสั่งตรวจทิ้งไว้ไม่นับเป็นความคืบหน้า
    const tree = looping(this.task) ? await git.tree(this.ws!) : "";
    // งานชิ้นเดียวถูกตรวจครบตั้งแต่งานย่อยแล้ว
    if (this.steps.length > 1) {
      const accept = this.steps.map((s) => `- ${s.title}: ${s.accept}`).join("\n");
      const failure = await this.check(this.ws!.dir, "ตรวจรวม", accept, v.summary, []);
      if (failure) {
        if (++this.integrationFailures >= this.task.team.maxRounds) {
          this.finish("escalated", { reason: `ตรวจรวมไม่ผ่าน ${this.integrationFailures} ครั้ง\n${failure.slice(0, 600)}` });
          return null;
        }
        return `${failure}\n\nassign งานแก้`;
      }
    }
    if (looping(this.task)) {
      const r = await this.reach(v.summary, tree);
      if (r.next === "again") return r.text;
      if (r.next === "stop") {
        this.finish("escalated", { reason: r.text });
        return null;
      }
    }
    await this.ship(v);
    this.openFound(v.found);
    return null;
  }

  private async ship(v: Done) {
    if (this.task.place === "folder") return this.finish("done");
    const body = [
      `## ทำอะไร\n${v.summary}`,
      `## ผลตรวจ (stili รันเอง)\n${(this.task.results ?? []).map((r) => `- ${r}`).join("\n") || "- ไม่มีคำสั่งตรวจในโปรเจกต์นี้"}`,
      `## ความเสี่ยงและการย้อน\n${v.risk ?? "ไม่ได้ระบุ"}\n\nย้อนได้ด้วยการ revert PR นี้`,
    ].join("\n\n");
    if (store.batching(this.project) && !this.task.prUrl) {
      const patch = await settleCard(this.project, this.task, this.ws!, v.title, body);
      return this.finish(patch.status!, patch);
    }
    const changed = await git.commit(this.ws!, v.title, v.summary);
    if (!changed) {
      return this.finish("done", { reason: NOTHING });
    }
    if (!this.task.prUrl && !(await git.hasRemote(this.ws!.dir))) {
      this.note("โปรเจกต์ไม่มี remote จึงไม่เปิด PR");
      return this.finish("done");
    }
    const url = await this.deps.openPr(this.ws!, this.task, v.title, `${body}${decisions(this.task)}`);
    this.finish("pr", { prUrl: url });
  }
}

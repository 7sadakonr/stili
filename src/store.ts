import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Team } from "./teams";
import type { Plan } from "./verdict";

/** done/pr = รอคน merge, closed = เสร็จจริง */
export type Status = "backlog" | "queued" | "running" | "done" | "pr" | "escalated" | "stopped" | "closed";
export type Source = "web" | "cli";
export type Place = "worktree" | "folder";
export interface Summary { doing: string; result: string; failed: string }
export interface Workspace { dir: string; branch?: string; base?: string; from?: string }
/** do ทำเลย, plan วางแผนแล้วรอคุณ, goal แตกเป็นหลายการ์ด */
/** งานย่อยที่ Advisor แตกให้ worker หนึ่งตัว (id ตรงกับ id สมาชิกในทีม) */
export interface Step {
  id: string; title: string; accept: string; instructions: string; after: string[];
  status: "todo" | "doing" | "done" | "failed"; attempts: number;
  /** ทำใน worktree ของตัวเองแล้ว merge กลับ */
  isolated: boolean; ws?: Workspace; report?: string;
  /** ลูกทีมคนที่เท่าไรที่ทำอยู่ */
  slot?: number;
  /** งานใน terminal: บทบาทในแผน สิ่งที่รออยู่ และทีมย่อยของ worker */
  role?: string; note?: string;
  team?: { id: string; role: string; title: string; status: "doing" | "done"; model?: string }[];
}
export interface Task {
  /** จำนวนครั้งที่ stili ลองใหม่เอง และเหตุผลที่ติดในแต่ละครั้ง */
  retries?: number; decided?: string[];
  id: string; projectId: string; title: string; body: string; source: Source;
  /** สำเนาทีมตอนสั่งงาน แก้ทีมทีหลังไม่กระทบงานที่สั่งไปแล้ว */
  team: Team; place: Place;
  status: Status; round: number; createdAt: number; ws?: Workspace; prUrl?: string; reason?: string; summary?: Summary;
  /** session id ของ claude ต่อสมาชิก ใช้คุยต่อด้วย --resume */
  sessions: Record<string, string>;
  /** resume: ระบบสั่งทำต่อเอง ไม่ใช่ข้อความจากผู้ใช้ */
  followup?: { member: string; text: string; resume?: boolean };
  /** ให้หัวหน้าถามได้หนึ่งรอบก่อนเริ่ม */
  interview?: boolean;
  plan?: Plan;
  /** ติด limit รอถึงเวลานี้ (ms) */
  waitUntil?: number;
  /** AI จัดทีมเอง */
  auto?: boolean;
  /** ให้ claude ที่เปิดใน terminal ทำ (session id) */
  session?: string;
  num?: number;
  /** 1 ด่วน, 2 สูง, 3 ปกติ, 4 ต่ำ */
  priority?: number;
  /** ลำดับในคอลัมน์ */
  order?: number;
  blockedBy?: string[];
  /** agent สั่งรอการ์ดอื่น (รหัสแบบ STI-7) มีค่าตั้งแต่สั่งรอจนกลับมาเริ่มทำ */
  wait?: { for: string[]; reason: string };
  /** id การ์ดที่เคยขอรอแล้ว กันวนไม่จบ */
  waited?: string[];
  /** ขอรอผิดกี่ครั้งติดกัน */
  waitErrors?: number;
  steps?: Step[];
  checks?: string[]; setup?: string;
  /** ยอด branch หลักที่เคยรวมเข้าการ์ดนี้ ไม่ลองซ้ำกับยอดเดิม */
  syncedBase?: string;
  /** การ์ดของงานที่ผู้ใช้พิมพ์สั่งใน terminal เอง */
  adopted?: boolean;
  /** กำลังแก้ PR ให้เข้ากับ branch หลัก */
  syncing?: boolean;
  /** การ์ดอื่นกำลังแก้อะไร ใส่ในคำสั่งงาน */
  nearby?: string;
  /** คำสั่งตรวจที่ล้มอยู่แล้วก่อนเริ่ม ไม่ใช้ตัดสินงานย่อย */
  baseline?: string[];
  /** ผลตรวจที่ server รันเอง ใส่ในเนื้อ PR */
  results?: string[];
  /** เปิดด้วย /stili:goal */
  goal?: boolean;
  /** เริ่มทำรอบล่าสุดเมื่อไร (ms) */
  startedAt?: number;
  /** ใครเปิดการ์ดนี้ ถ้าไม่ใช่คนกดจากหน้าเว็บ */
  openedBy?: { kind: "found" | "terminal"; task?: string };
  /** คนลากกลับมาเก็บ AI ไม่หยิบเอง */
  hold?: boolean;
  /** คนสั่งให้เริ่มทันที ไม่รอจำนวนงานสูงสุด */
  startNow?: boolean;
  /** คนย้ายการ์ดเอง ระบบไม่ย้ายต่อ */
  manual?: boolean;
  /** รออะไรอยู่ใน "รอคุณ" */
  awaiting?: "cli";
  backlogAt?: number;
  /** ให้ทีมเบื้องหลังทำ ไม่ส่งเข้า terminal */
  background?: boolean;
  /** stili เลือก claude ใน terminal ให้เอง เริ่มใหม่แล้วเลือกใหม่ได้ */
  routed?: boolean;
  /** claude ใน terminal ทำแบบ Orchestrator → worker และปิดงานได้เมื่อตรวจผ่านครบ */
  orchestrated?: boolean;
  /** session ล่าสุดที่ได้คำสั่งงานนี้ ตัวใหม่ต้องได้คำสั่งเต็ม */
  seenBy?: string;
  /** คำขอสิทธิ์ที่ Permission agent หรือคุณตัดสินแล้ว */
  permissions?: Permit[];
  /** รอเข้า branch รวม: หัวข้อและเนื้อที่จะใส่ใน PR รวม */
  handoff?: { title: string; body: string };
  /** เข้า branch รวมของรอบไหนแล้ว commit คือยอด branch ของการ์ดตอนรวม */
  batched?: { id: string; commit: string };
  /** จบโดยไม่มีอะไรเปลี่ยน */
  unchanged?: boolean;
  /** ถูกส่งกลับมาแก้ตอนเข้า branch รวมกี่ครั้ง */
  batchFixes?: number;
  /** ผลผู้ตรวจเป้าหมายแต่ละรอบ (src/loop.ts) */
  loops?: { pass: boolean; reason: string; agent?: string; tree?: string; steps?: number }[];
  /** รอบเป้าหมาย (จำนวน loops) ที่เคยสั่งให้สร้างผู้ตรวจแล้ว */
  goalAsked?: number;
  /** ข้อความสั่งเพิ่มจากผู้ใช้ */
  asked?: string[];
}
/** รอบที่เปิดอยู่: การ์ดที่ผ่านตรวจเข้า branch นี้ แล้วจบด้วย PR เดียว */
export interface Batch {
  id: string; branch: string; base: string; prUrl?: string; error?: string;
  /** push หรือเปิด PR ไม่สำเร็จกี่ครั้ง และจะลองใหม่เมื่อไร */
  fails?: number; retryAt?: number;
  /** sha ล่าสุดที่ push แล้ว */
  pushed?: string;
  /** การ์ดแก้เมื่อ branch หลักชนกับ branch รวม */
  fix?: { task: string; base: string };
}
export interface Permit { id: string; at: number; agent: string; tool: string; what: string; behavior: "allow" | "deny" | "ask"; by: "rule" | "ai" | "you"; reason: string }
export interface Project { id: string; name: string; path: string; git?: boolean; autoPick?: boolean;
  /** ตามแก้ PR ให้เข้ากับ branch หลัก ค่าเริ่มต้นเปิด */
  keepUp?: boolean;
  /** รวมการ์ดที่เสร็จเข้า branch เดียว ค่าเริ่มต้นเปิด */
  batching?: boolean;
  batch?: Batch;
  /** commit ของรอบที่ PR ถูกปิดโดยไม่ merge */
  rejected?: { task: string; commit: string }[] }
export interface Config {
  maxTasks: number; compact: number; summarizerModel: string;
  claudeConfigDir?: string;
  advisorModel: string;
  /** model ของลูกทีมที่ Orchestrator สร้าง */
  workerModel: string;
  reviewerModel: string;
  /** ลูกทีมที่ทำพร้อมกันได้ต่อหนึ่งงาน */
  teamSize: number;
  /** "tabs": งานของทีม AI ไปที่แท็บ `stili work` เท่านั้น ไม่รันเบื้องหลังเอง */
  run: "auto" | "tabs";
  /** แท็บคนงานที่ stili เปิดเองใน Arctri ได้ต่อโปรเจกต์ 0 คือไม่เปิด */
  arctriTabs: number;
  /** งานจากบอร์ดไม่ถามสิทธิ์ บล็อกเฉพาะที่กฎห้าม */
  allowAll: boolean;
  /** ไม่มีคนเฝ้า: ไม่รอคำตอบ และลองการ์ดที่ติดใหม่เองจนได้ PR */
  unattended: boolean;
  /** ค่าเริ่มต้นของโปรเจกต์ที่ไม่ได้ตั้งเอง: รวมการ์ดเป็น PR เดียว */
  batching: boolean;
  /** รอบสูงสุดของ loop จนถึงเป้าหมาย 0 คือปิด */
  maxLoops: number;
  /** model ของ Permission agent */
  permissionModel: string;
  /** เปิด claude ใน terminal แล้วเปิด server และเพิ่มโปรเจกต์ให้เอง */
  autoStart: boolean;
  /** config dir ของ claude ที่เคยใช้ ("" คือค่า default) ใช้หา session ใน terminal */
  configDirs: string[];
}

/** session ใน terminal ที่ผู้ใช้ปิดไม่ให้รับงานจากบอร์ด */

export const home = () => process.env.STILI_HOME ?? join(homedir(), ".stili");

/** แท็บ Arctri ที่ stili เปิดเอง เก็บแค่ id กับเวลา ห้ามเก็บ token */
export const openedTabs = () => readJson<{ id: string; at: number }[]>(join(home(), "arctri.json"), []);
export const addOpenedTab = (id: string) => writeJson(join(home(), "arctri.json"), [...openedTabs(), { id, at: Date.now() }].slice(-50));

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}
export function writeJson(file: string, value: unknown) {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

const DEFAULTS: Config = { maxTasks: 4, compact: 400_000, summarizerModel: "haiku", advisorModel: "opus", workerModel: "sonnet", reviewerModel: "sonnet", teamSize: 3, permissionModel: "haiku", run: "tabs", arctriTabs: 2, allowAll: true, unattended: true, batching: true, maxLoops: 5, configDirs: [""], autoStart: true };
export function config(): Config {
  return { ...DEFAULTS, ...readJson<Partial<Config>>(join(home(), "config.json"), {}) };
}
export function saveConfig(patch: Partial<Config>) {
  writeJson(join(home(), "config.json"), { ...readJson<object>(join(home(), "config.json"), {}), ...patch });
}
/** token ถาวร ลิงก์หน้าเว็บจึงไม่เปลี่ยนเมื่อ server เปิดใหม่ */
export function token(): string {
  const file = join(home(), "token");
  if (!existsSync(file)) {
    mkdirSync(home(), { recursive: true });
    writeFileSync(file, crypto.randomUUID().replaceAll("-", ""), { mode: 0o600 });
  }
  return readFileSync(file, "utf8").trim();
}
export function rememberConfigDir(dir: string) {
  const all = config().configDirs;
  if (!all.includes(dir)) saveConfig({ configDirs: [...all, dir] });
}

/** ~/x เป็นที่เดียวกับ /Users/…/x และ ~/.claude คือค่าเริ่มต้น ("") */
const accountDir = (dir: string) => {
  const full = dir === "default" || !dir ? "" : dir.replace(/^~(?=\/|$)/, homedir()).replace(/\/+$/, "");
  return full === join(homedir(), ".claude") ? "" : full;
};
/** config dir เดียวที่ stili ใช้เมื่อตั้ง claudeConfigDir ("" คือบัญชีธรรมดา) ไม่ตั้ง = undefined ใช้ทุกบัญชี */
export function account(): string | undefined {
  const set = config().claudeConfigDir;
  return set ? accountDir(set) : undefined;
}
export const ownAccount = (dir: string) => account() === undefined || accountDir(dir) === account();

export const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export const projects = () => readJson<Project[]>(join(home(), "projects.json"), []);
export const setAutoPick = (pid: string, autoPick: boolean) => setProject(pid, { autoPick });
export const setKeepUp = (pid: string, keepUp: boolean) => setProject(pid, { keepUp });
export const setBatching = (pid: string, batching: boolean) => setProject(pid, { batching });
/** ไม่ส่ง batch คือจบรอบ */
export const setBatch = (pid: string, batch?: Batch) => setProject(pid, { batch });
export const addRejected = (pid: string, list: NonNullable<Project["rejected"]>) =>
  setProject(pid, { rejected: [...(project(pid)?.rejected ?? []), ...list].slice(-50) });
export const batching = (p: Project) => p.git !== false && (p.batching ?? config().batching);
/** รอบที่เปิดอยู่ อ่านจากไฟล์เสมอ เพราะ object ที่ผู้เรียกถือไว้อาจเก่า */
export function openBatch(p: Project): Batch | undefined {
  const now = project(p.id) ?? p;
  return batching(now) ? now.batch : undefined;
}
function setProject(pid: string, patch: Partial<Project>) {
  writeJson(join(home(), "projects.json"), projects().map((p) => (p.id === pid ? { ...p, ...patch } : p)));
}
export const teamSize = (v: unknown = config().teamSize) => Math.min(8, Math.max(1, Math.floor(Number(v)) || 3));
export const project = (pid: string) => projects().find((p) => p.id === pid);

const gitOut = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, ...args]);
  return r.success ? r.stdout.toString().trim() : null;
};

/** โฟลเดอร์ที่เป็น git repo ใช้ root ของ repo โฟลเดอร์ธรรมดาใช้ได้เฉพาะงานแบบโฟลเดอร์จริง */
export function addProject(path: string, opts: { gitOnly?: boolean } = {}): Project {
  const full = resolve(path);
  if (!existsSync(full) || !statSync(full).isDirectory()) throw new Error(`ไม่พบโฟลเดอร์: ${path}`);
  const root = gitOut(full, "rev-parse", "--show-toplevel");
  if (!root && opts.gitOnly) throw new Error(`ไม่ใช่ git repo: ${path}`);
  const dir = realpathSync(root ?? full);
  const all = projects();
  const found = all.find((p) => p.path === dir);
  if (found) return found;
  const p: Project = { id: newId(), name: basename(dir), path: dir, git: !!root };
  writeJson(join(home(), "projects.json"), [...all, p]);
  // .stili/ อยู่ในเครื่องเท่านั้น ไม่ให้ติดเข้า commit
  const common = root && gitOut(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common) {
    const exclude = join(common, "info", "exclude");
    mkdirSync(join(common, "info"), { recursive: true });
    if (!existsSync(exclude) || !readFileSync(exclude, "utf8").includes(".stili/")) appendFileSync(exclude, "\n.stili/\n");
  }
  return p;
}

const roots = new Map<string, string>();
/** root ของ repo หลักที่โฟลเดอร์นี้อยู่ (worktree นับเป็น repo เดียวกัน) หรือ null ถ้าไม่ใช่ git */
export function repoRoot(cwd: string): string | null {
  const known = roots.get(cwd);
  if (known) return known;
  if (!existsSync(cwd)) return null;
  const common = gitOut(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!common) return null;
  const root = common.endsWith("/.git") ? dirname(common) : gitOut(cwd, "rev-parse", "--show-toplevel");
  if (!root) return null;
  roots.set(cwd, realpathSync(root));
  return roots.get(cwd)!;
}
/** เปิด claude ในโฟลเดอร์ไหน เพิ่ม repo ของมันเป็นโปรเจกต์ */
export function addRepo(cwd: string) {
  const root = repoRoot(cwd);
  if (root && !projects().some((p) => p.path === root)) addProject(root, { gitOnly: true });
}

export const stiliDir = (p: Project) => join(p.path, ".stili");
const tasksFile = (p: Project) => join(stiliDir(p), "tasks.json");
// งานจากรุ่นก่อนไม่มีทีม อ่านไม่ได้จึงข้าม
export function tasks(p: Project): Task[] {
  const list = readJson<Task[]>(tasksFile(p), []).filter((t) => t.team);
  // งานจากรุ่นก่อนยังไม่มีเลข
  let last = Math.max(0, ...list.map((t) => t.num ?? 0));
  for (const t of [...list].sort((a, b) => a.createdAt - b.createdAt)) t.num ??= ++last;
  return list;
}
/** รหัสงานแบบ STI-7 */
export const taskKey = (p: Project, t: Task) => `${p.name.replace(/[^A-Za-z0-9]/g, "").slice(0, 3).toUpperCase() || "T"}-${t.num}`;
export const allTasks = () => projects().flatMap(tasks).sort((a, b) => a.createdAt - b.createdAt);
export const findTask = (tid: string) => allTasks().find((t) => t.id === tid);

export interface NewTask {
  title: string; body?: string; source: Source; team: Team; place?: Place; interview?: boolean;
  auto?: boolean; priority?: number; blockedBy?: string[]; backlog?: boolean; session?: string;
  goal?: boolean; openedBy?: Task["openedBy"]; background?: boolean;
}
export function addTask(p: Project, input: NewTask): Task {
  const title = input.title?.trim();
  if (!title) throw new Error("ต้องมีหัวข้องาน");
  const place = input.place ?? (p.git === false ? "folder" : "worktree");
  if (place === "worktree" && p.git === false) throw new Error("โฟลเดอร์นี้ไม่ใช่ git repo เลือกทำในโฟลเดอร์จริง");
  const list = tasks(p);
  const t: Task = {
    id: newId(), projectId: p.id, title, body: input.body ?? "", source: input.source, team: input.team, place,
    status: input.backlog ? "backlog" : "queued", round: 0, createdAt: Date.now(), sessions: {}, interview: !!input.interview,
    auto: !!input.auto, session: input.session, priority: priority(input.priority), order: Date.now(), blockedBy: input.blockedBy ?? [],
    num: Math.max(0, ...list.map((x) => x.num!)) + 1,
    goal: input.goal, openedBy: input.openedBy,
    backlogAt: input.backlog ? Date.now() : undefined, background: input.background,
  };
  writeJson(tasksFile(p), [...list, t]);
  return t;
}
export const priority = (v: unknown) => ([1, 2, 3, 4].includes(Number(v)) ? Number(v) : 3);
export function updateTask(tid: string, patch: Partial<Task>): Task {
  for (const p of projects()) {
    const list = tasks(p);
    const i = list.findIndex((t) => t.id === tid);
    if (i < 0) continue;
    const started = patch.status === "running" && list[i]!.status !== "running";
    list[i] = { ...list[i]!, ...patch, ...(started ? { startedAt: Date.now() } : {}) };
    writeJson(tasksFile(p), list);
    return list[i]!;
  }
  throw new Error(`ไม่พบงาน ${tid}`);
}

export function memory(p: Project): string {
  const f = join(stiliDir(p), "memory.md");
  return existsSync(f) ? readFileSync(f, "utf8").slice(-8000) : "";
}
export function remember(p: Project, note: string) {
  mkdirSync(stiliDir(p), { recursive: true });
  appendFileSync(join(stiliDir(p), "memory.md"), note.trim() + "\n\n");
}

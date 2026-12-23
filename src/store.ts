import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Team } from "./teams";
import type { Plan } from "./verdict";

export type Status = "queued" | "running" | "done" | "pr" | "escalated" | "stopped";
export type Source = "web" | "cli";
export type Place = "worktree" | "folder";
export interface Summary { doing: string; result: string; failed: string }
export interface Workspace { dir: string; branch?: string; base?: string; from?: string }
export interface Task {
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
}
export interface Project { id: string; name: string; path: string; git?: boolean }
export interface Config {
  maxTasks: number; compact: number; summarizerModel: string;
  claudeConfigDir?: string;
  /** เปิด claude ใน terminal แล้วเปิด server และเพิ่มโปรเจกต์ให้เอง */
  autoStart: boolean;
  /** config dir ของ claude ที่เคยใช้ ("" คือค่า default) ใช้หา session ใน terminal */
  configDirs: string[];
}

export const home = () => process.env.STILI_HOME ?? join(homedir(), ".stili");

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

const DEFAULTS: Config = { maxTasks: 4, compact: 400_000, summarizerModel: "haiku", configDirs: [""], autoStart: true };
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

export const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export const projects = () => readJson<Project[]>(join(home(), "projects.json"), []);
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

export const stiliDir = (p: Project) => join(p.path, ".stili");
const tasksFile = (p: Project) => join(stiliDir(p), "tasks.json");
// งานจากรุ่นก่อนไม่มีทีม อ่านไม่ได้จึงข้าม
export const tasks = (p: Project) => readJson<Task[]>(tasksFile(p), []).filter((t) => t.team);
export const allTasks = () => projects().flatMap(tasks).sort((a, b) => a.createdAt - b.createdAt);
export const findTask = (tid: string) => allTasks().find((t) => t.id === tid);

export function addTask(p: Project, input: { title: string; body?: string; source: Source; team: Team; place?: Place; interview?: boolean }): Task {
  const title = input.title?.trim();
  if (!title) throw new Error("ต้องมีหัวข้องาน");
  const place = input.place ?? (p.git === false ? "folder" : "worktree");
  if (place === "worktree" && p.git === false) throw new Error("โฟลเดอร์นี้ไม่ใช่ git repo เลือกทำในโฟลเดอร์จริง");
  const t: Task = {
    id: newId(), projectId: p.id, title, body: input.body ?? "", source: input.source, team: input.team, place,
    status: "queued", round: 0, createdAt: Date.now(), sessions: {}, interview: !!input.interview,
  };
  writeJson(tasksFile(p), [...tasks(p), t]);
  return t;
}
export function updateTask(tid: string, patch: Partial<Task>): Task {
  for (const p of projects()) {
    const list = tasks(p);
    const i = list.findIndex((t) => t.id === tid);
    if (i < 0) continue;
    list[i] = { ...list[i]!, ...patch };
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

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export type Status = "queued" | "running" | "pr" | "escalated" | "stopped";
export type Source = "web" | "cli" | "github";
export interface Summary { doing: string; result: string; failed: string }
export interface Task {
  id: string; projectId: string; title: string; body: string; source: Source; issue?: number;
  status: Status; round: number; createdAt: number; branch?: string; prUrl?: string; reason?: string; summary?: Summary;
}
export interface Project { id: string; name: string; path: string }
export interface Config {
  loop: boolean; label: string; maxRounds: number; maxMinutes: number; compact: number;
  models: { orchestrator: string; worker: string; advisor: string; summarizer: string };
  claudeConfigDir?: string;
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

const DEFAULTS: Config = {
  loop: true, label: "stili", maxRounds: 3, maxMinutes: 30, compact: 400_000,
  models: { orchestrator: "opus", worker: "sonnet", advisor: "opus", summarizer: "haiku" },
};
export function config(): Config {
  const saved = readJson<Partial<Config>>(join(home(), "config.json"), {});
  return { ...DEFAULTS, ...saved, models: { ...DEFAULTS.models, ...saved.models } };
}
export function saveConfig(patch: Partial<Config>) {
  writeJson(join(home(), "config.json"), { ...config(), ...patch });
}

const id = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export const projects = () => readJson<Project[]>(join(home(), "projects.json"), []);
export const project = (pid: string) => projects().find((p) => p.id === pid);

export function addProject(path: string): Project {
  const root = Bun.spawnSync(["git", "-C", resolve(path), "rev-parse", "--show-toplevel"]);
  if (!root.success) throw new Error(`ไม่ใช่ git repo: ${path}`);
  const dir = realpathSync(root.stdout.toString().trim());
  const all = projects();
  const found = all.find((p) => p.path === dir);
  if (found) return found;
  const p = { id: id(), name: basename(dir), path: dir };
  writeJson(join(home(), "projects.json"), [...all, p]);
  // .stili/ อยู่ในเครื่องเท่านั้น ไม่ให้ติดเข้า commit
  const common = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.toString().trim();
  const exclude = join(common, "info", "exclude");
  mkdirSync(join(common, "info"), { recursive: true });
  if (!existsSync(exclude) || !readFileSync(exclude, "utf8").includes(".stili/")) appendFileSync(exclude, "\n.stili/\n");
  return p;
}

export const stiliDir = (p: Project) => join(p.path, ".stili");
const tasksFile = (p: Project) => join(stiliDir(p), "tasks.json");
export const tasks = (p: Project) => readJson<Task[]>(tasksFile(p), []);
export const allTasks = () => projects().flatMap(tasks).sort((a, b) => a.createdAt - b.createdAt);
export const findTask = (tid: string) => allTasks().find((t) => t.id === tid);

export function addTask(p: Project, input: { title: string; body?: string; source: Source; issue?: number }): Task {
  const title = input.title?.trim();
  if (!title) throw new Error("ต้องมีหัวข้อ bug");
  const t: Task = {
    id: id(), projectId: p.id, title, body: input.body ?? "", source: input.source, issue: input.issue,
    status: "queued", round: 0, createdAt: Date.now(),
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

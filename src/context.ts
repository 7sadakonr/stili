// สิ่งที่ช่องสั่งงานอ้างถึง: ไฟล์แนบ, ไฟล์ในโปรเจกต์ (@) และ skill (/)
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { childEnv } from "./agent";
import { newId, readJson, stiliDir, type FileRef, type Project } from "./store";

export const MAX_UPLOAD = 25 * 1024 * 1024;
export const MAX_FILES = 10;
/** ชนิดที่ให้ browser แสดง ชนิดอื่นเก็บได้แต่ไม่ส่งกลับ */
export const IMAGES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

export const uploadDir = (p: Project) => join(stiliDir(p), "uploads");

export function saveUpload(p: Project, name: string, data: Uint8Array): { id: string; name: string } {
  if (!data.byteLength) throw new Error("ไฟล์ว่าง");
  if (data.byteLength > MAX_UPLOAD) throw new Error("ไฟล์ใหญ่เกิน 25 MB");
  const clean = basename(name.replaceAll("\\", "/")).replace(/[^\p{L}\p{M}\p{N}._ -]/gu, "_").replace(/^\.+/, "").slice(-80) || "file";
  const id = `${newId()}-${clean}`;
  mkdirSync(uploadDir(p), { recursive: true });
  writeFileSync(join(uploadDir(p), id), data, { mode: 0o600 });
  return { id, name: clean };
}

/** แปลง id ที่หน้าเว็บส่งมาเป็น path ชื่อที่พาออกนอกโฟลเดอร์ใช้ไม่ได้ */
export function uploaded(p: Project, input: unknown): FileRef[] {
  const ids = Array.isArray(input) ? input.map(String) : [];
  if (ids.length > MAX_FILES) throw new Error(`แนบได้ไม่เกิน ${MAX_FILES} ไฟล์`);
  return ids.map((id) => {
    const path = join(uploadDir(p), id);
    if (id !== basename(id) || id.startsWith(".") || !existsSync(path)) throw new Error("ไม่พบไฟล์แนบ");
    return { name: id.slice(id.indexOf("-") + 1), path };
  });
}
export const imageType = (name: string) => IMAGES[extname(name).toLowerCase()];

export function files(p: Project, query: string): string[] {
  const r = Bun.spawnSync(["git", "-C", p.path, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { env: childEnv() });
  if (!r.success) return [];
  const q = query.toLowerCase();
  return r.stdout.toString().split("\0")
    .filter((f) => f && !f.startsWith(".stili/") && f.toLowerCase().includes(q))
    // ชื่อไฟล์ตรงมาก่อน path ที่สั้นกว่ามาก่อน
    .sort((a, b) => Number(!basename(a).toLowerCase().includes(q)) - Number(!basename(b).toLowerCase().includes(q)) || a.length - b.length)
    .slice(0, 30);
}

export interface Skill { name: string; description: string; path: string }

const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
function read(name: string, path: string): Skill | null {
  try {
    if (!statSync(path).isFile()) return null;
    const head = readFileSync(path, "utf8").slice(0, 4000).match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const description = head.match(/^description:\s*(.*)$/m)?.[1]?.replace(/^["'>|-]+\s*|["']$/g, "") ?? "";
    return { name, description: description.slice(0, 200), path };
  } catch {
    return null;
  }
}
function scan(root: string, prefix: string): (Skill | null)[] {
  return [
    ...list(join(root, "skills")).map((d) => read(prefix + d, join(root, "skills", d, "SKILL.md"))),
    ...list(join(root, "commands")).filter((f) => f.endsWith(".md")).map((f) => read(prefix + f.slice(0, -3), join(root, "commands", f))),
  ];
}

/** skill ที่โปรเจกต์นี้ใช้ได้: ของโปรเจกต์ ของผู้ใช้ แล้วของ plugin ชื่อซ้ำให้ตัวแรกชนะ */
export function skills(p: Project): Skill[] {
  const dir = (childEnv().CLAUDE_CONFIG_DIR || join(homedir(), ".claude")).replace(/^~(?=\/|$)/, homedir());
  const installed = readJson<{ plugins?: Record<string, { scope?: string; projectPath?: string; installPath?: string }[]> }>(join(dir, "plugins", "installed_plugins.json"), {});
  const plugins = Object.entries(installed.plugins ?? {}).flatMap(([key, entries]) => {
    const e = entries.find((x) => x.scope === "user" || x.projectPath === p.path);
    return e?.installPath ? scan(e.installPath, `${key.split("@")[0]}:`) : [];
  });
  const seen = new Set<string>();
  return [...scan(join(p.path, ".claude"), ""), ...scan(dir, ""), ...plugins]
    .filter((s): s is Skill => !!s && !seen.has(s.name) && !!seen.add(s.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** skill ที่ถูกเรียกด้วย /ชื่อ ในข้อความ */
export function mentioned(p: Project, text: string): FileRef[] {
  const names = new Set([...text.matchAll(/(?:^|\s)\/([\w:.-]+)/g)].map((m) => m[1]!));
  return names.size ? skills(p).filter((s) => names.has(s.name)).slice(0, 5).map(({ name, path }) => ({ name, path })) : [];
}

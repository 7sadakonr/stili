import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];

/** โฟลเดอร์ชั่วคราวของเทสต์ ต้องสร้างผ่านตัวนี้เท่านั้นจึงจะถูกลบเมื่อรันจบ (tests/setup.ts) */
export function tempDir(prefix: string, base = tmpdir()) {
  const dir = mkdtempSync(join(base, prefix));
  made.push(dir);
  return dir;
}

/** ลบเฉพาะโฟลเดอร์ที่โปรเซสนี้สร้างเอง */
export function removeTempDirs() {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

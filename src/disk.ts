// เตือนเมื่อพื้นที่ดิสก์เหลือน้อย เตือนอย่างเดียว ไม่หยุดหรือกันการ์ด
import { statfsSync } from "node:fs";
import * as store from "./store";

const GB = 1024 ** 3;
const DEFAULT_MIN_GB = 5;
const CHECK_MS = 60_000;
const REPEAT_MS = 3600_000;

/** พื้นที่ว่างที่น้อยที่สุด (byte) path ที่อ่านไม่ได้ถูกข้าม อ่านไม่ได้เลยคืน undefined */
export function freeBytes(paths: string[]): number | undefined {
  let min: number | undefined;
  for (const path of paths) {
    try {
      const s = statfsSync(path);
      min = Math.min(min ?? Infinity, s.bavail * s.bsize);
    } catch {}
  }
  return min;
}

/** เกณฑ์เป็น GB ปรับด้วย STILI_MIN_FREE_GB (0 = ปิด) */
export function minFreeGb(value = process.env.STILI_MIN_FREE_GB): number {
  const n = value?.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_GB;
}

function watched(): string[] {
  try {
    return ["/tmp", store.home(), ...store.projects().map((p) => p.path)];
  } catch {
    // อ่านรายการโปรเจกต์ไม่ได้ ยังตรวจดิสก์หลักต่อ
    return ["/tmp", store.home()];
  }
}

export function diskWarning(paths = watched()): string | undefined {
  const min = minFreeGb();
  const free = min ? freeBytes(paths) : undefined;
  if (free === undefined || free >= min * GB) return;
  // ปัดลง ไม่ให้ขึ้นว่าเหลือ 5.0 GB ทั้งที่ต่ำกว่าเกณฑ์ 5 GB
  const left = (Math.floor((free / GB) * 10) / 10).toFixed(1);
  return `พื้นที่ดิสก์เหลือ ${left} GB (ต่ำกว่า ${min} GB) เคลียร์พื้นที่ก่อนปล่อยงานข้ามคืน`;
}

/** เรียกได้ทุก tick ตรวจจริงนาทีละครั้ง แจ้งซ้ำชั่วโมงละครั้งจนกว่าจะกลับมาปกติ */
export function diskWatch(notify: (text: string) => void, read: () => string | undefined = diskWarning, now: () => number = Date.now) {
  let checked = -Infinity, told = -Infinity;
  return () => {
    const at = now();
    if (at - checked < CHECK_MS) return;
    checked = at;
    const warning = read();
    if (!warning) { told = -Infinity; return; }
    if (at - told < REPEAT_MS) return;
    told = at;
    console.error(warning);
    notify(warning);
  };
}
